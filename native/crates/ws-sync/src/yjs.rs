//! A bounded check of Yjs v1 updates, run before any Yjs library sees the bytes.
//!
//! Why our own: `yrs` (the Rust Yjs) reserves memory from counts it reads, so 25 crafted bytes
//! make it allocate about 260 MB (measured; see the crate docs). This reader allocates
//! nothing, does work linear in the input, and refuses:
//!
//! - any count larger than the bytes left could hold (every element takes at least a byte);
//! - nesting deeper than [`MAX_DEPTH`];
//! - clocks and lengths past `u32` (yrs keeps them in 32 bits and panics on overflow, found by
//!   fuzzing), and empty structs (which Yjs never makes);
//! - legacy JSON content (Yjs 12's), XML hooks, and GC structs with flag bits, all of which
//!   `yrs` reads differently from Yjs (each found by fuzzing);
//! - anything Yjs 13.6 (`Y.decodeUpdate`, which main's server runs on every push) would throw
//!   on: unknown struct or content refs, a Skip with flag bits, strings that aren't UTF-8 (lib0
//!   decodes them with `fatal: true`), JSON that `JSON.parse` refuses, unknown `any` tags, a
//!   subdocument without options, and integers past 2^53 − 1.
//!
//! It accepts a strict subset of what Yjs accepts (never more), so what passes here also
//! opens in the apps. Honest encoders (Yjs, yrs) never produce what the extra strictness
//! refuses (over-long varints, extreme nesting, bytes read past the end of the update).

/// Deepest nesting of `any` values (arrays, objects) and JSON.
pub const MAX_DEPTH: u32 = 128;

/// Most structs plus delete ranges in one update. `yrs` takes about 25 bytes of memory per
/// struct to decode and about 90 to merge (measured: 4 M two-byte structs, 8 MB, decode in
/// 100 MB and a merge of two in 376 MB), so this bounds what one update can make it use.
/// Yjs joins neighbouring structs when it encodes, so honest updates stay far below it.
pub const MAX_ITEMS: usize = 1_000_000;

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Debug)]
struct Malformed;

type Check<T = ()> = Result<T, Malformed>;

struct Reader<'a> {
    bytes: &'a [u8],
    /// Structs and delete ranges still allowed ([`MAX_ITEMS`]).
    budget: usize,
}

impl<'a> Reader<'a> {
    fn spend(&mut self, n: usize) -> Check {
        self.budget = self.budget.checked_sub(n).ok_or(Malformed)?;
        Ok(())
    }

    fn remaining(&self) -> usize {
        self.bytes.len()
    }

    fn u8(&mut self) -> Check<u8> {
        let (&first, rest) = self.bytes.split_first().ok_or(Malformed)?;
        self.bytes = rest;
        Ok(first)
    }

    fn take(&mut self, n: usize) -> Check<&'a [u8]> {
        let (head, rest) = self.bytes.split_at_checked(n).ok_or(Malformed)?;
        self.bytes = rest;
        Ok(head)
    }

    /// lib0 `readVarUint`, but refusing values past 2^53 − 1 and encodings over 8 bytes.
    fn var_uint(&mut self) -> Check<u64> {
        let mut value: u64 = 0;
        for shift in (0..56).step_by(7) {
            let byte = self.u8()?;
            value |= u64::from(byte & 0x7f) << shift;
            if byte & 0x80 == 0 {
                return if value <= MAX_SAFE_INTEGER {
                    Ok(value)
                } else {
                    Err(Malformed)
                };
            }
        }
        Err(Malformed)
    }

    /// lib0 `readVarInt` (6 value bits and a sign in the first byte), same limits.
    fn var_int(&mut self) -> Check {
        let first = self.u8()?;
        if first & 0x80 == 0 {
            return Ok(());
        }
        let mut value = u64::from(first & 0x3f);
        for shift in (6..55).step_by(7) {
            let byte = self.u8()?;
            value |= u64::from(byte & 0x7f) << shift;
            if byte & 0x80 == 0 {
                return if value <= MAX_SAFE_INTEGER {
                    Ok(())
                } else {
                    Err(Malformed)
                };
            }
        }
        Err(Malformed)
    }

    /// A clock or length, which yrs keeps in a `u32`.
    fn u32(&mut self) -> Check<u32> {
        u32::try_from(self.var_uint()?).map_err(|_| Malformed)
    }

    /// A struct's length: in `u32` and not zero.
    fn len(&mut self) -> Check<u32> {
        match self.u32()? {
            0 => Err(Malformed),
            n => Ok(n),
        }
    }

    /// A count of elements that each take at least `min_bytes`.
    fn count(&mut self, min_bytes: usize) -> Check<usize> {
        let n = usize::try_from(self.var_uint()?).map_err(|_| Malformed)?;
        if n > self.remaining().checked_div(min_bytes).unwrap_or(0) {
            return Err(Malformed);
        }
        Ok(n)
    }

    fn var_bytes(&mut self) -> Check<&'a [u8]> {
        let n = usize::try_from(self.var_uint()?).map_err(|_| Malformed)?;
        self.take(n)
    }

    /// lib0 `readVarString`: UTF-8, fatal on invalid sequences.
    fn string(&mut self) -> Check<&'a str> {
        core::str::from_utf8(self.var_bytes()?).map_err(|_| Malformed)
    }

    /// Yjs V1 `readJSON`: `JSON.parse` of a string.
    fn json(&mut self) -> Check {
        json(self.string()?.as_bytes())
    }

    /// lib0 `readAny`. Returns whether it was `null` or `undefined`.
    fn any(&mut self, depth: u32) -> Check<bool> {
        if depth > MAX_DEPTH {
            return Err(Malformed);
        }
        let deeper = depth.saturating_add(1);
        match self.u8()? {
            127 | 126 => return Ok(true),
            125 => self.var_int()?,
            124 => {
                self.take(4)?;
            }
            123 | 122 => {
                self.take(8)?;
            }
            121 | 120 => {}
            119 => {
                self.string()?;
            }
            118 => {
                // Each entry: a key (at least its length byte) and a value (a tag byte).
                for _ in 0..self.count(2)? {
                    self.string()?;
                    self.any(deeper)?;
                }
            }
            117 => {
                for _ in 0..self.count(1)? {
                    self.any(deeper)?;
                }
            }
            116 => {
                self.var_bytes()?;
            }
            _ => return Err(Malformed),
        }
        Ok(false)
    }

    /// An ID: client and clock.
    fn id(&mut self) -> Check {
        self.var_uint()?;
        self.u32()?;
        Ok(())
    }

    /// Yjs `readItemContent` for content refs 1–9. Returns the content's length in clock
    /// ticks (Yjs `getLength`).
    fn content(&mut self, content_ref: u8) -> Check<u32> {
        let mut length = 1;
        match content_ref {
            // Deleted: a length.
            1 => length = self.len()?,
            // Legacy JSON (from Yjs before 13): refused. `yrs` can't decode it when it has
            // items, and re-encodes it with none as `[""]`, which Yjs then can't parse (found
            // by fuzzing): an update that passed here would come out of a merge as one the
            // apps throw on.
            2 => return Err(Malformed),
            // Binary.
            3 => {
                self.var_bytes()?;
            }
            // String: as long as it is in UTF-16 units.
            4 => {
                let units = self.string()?.encode_utf16().count();
                length = u32::try_from(units).map_err(|_| Malformed)?;
            }
            // Embed: JSON.
            5 => self.json()?,
            // Format: a key and JSON.
            6 => {
                self.string()?;
                self.json()?;
            }
            // Type: a type ref; XML elements also have a name. XML hooks (5) are refused: yrs
            // doesn't read a hook's name, so it parses the bytes after a hook differently from
            // Yjs (found by fuzzing; it then panicked on what it took for a delete set).
            7 => match self.var_uint()? {
                0 | 1 | 2 | 4 | 6 => {}
                3 => {
                    self.string()?;
                }
                _ => return Err(Malformed),
            },
            // Any: `any` values.
            8 => {
                let n = self.count(1)?;
                for _ in 0..n {
                    self.any(0)?;
                }
                length = u32::try_from(n).map_err(|_| Malformed)?;
            }
            // Doc: a guid and options, which Yjs reads `.shouldLoad` from (so not null).
            9 => {
                self.string()?;
                if self.any(0)? {
                    return Err(Malformed);
                }
            }
            _ => return Err(Malformed),
        }
        if length == 0 {
            return Err(Malformed);
        }
        Ok(length)
    }

    /// One struct (Yjs `lazyStructReaderGenerator`). Returns its length in clock ticks.
    fn structure(&mut self) -> Check<u32> {
        let info = self.u8()?;
        if info == 10 {
            // Skip.
            return self.len();
        }
        let content_ref = info & 0x1f;
        if content_ref == 0 {
            // GC. Yjs reads any info with content ref 0 as GC and always writes a plain 0; yrs
            // reads the flag bits first and then an origin (found by fuzzing): flags refused.
            if info != 0 {
                return Err(Malformed);
            }
            return self.len();
        }
        let has_origin = info & 0x80 != 0;
        let has_right = info & 0x40 != 0;
        if has_origin {
            self.id()?;
        }
        if has_right {
            self.id()?;
        }
        if !has_origin && !has_right {
            // The parent: a root type's name, or the ID of the item holding it.
            if self.var_uint()? == 1 {
                self.string()?;
            } else {
                self.id()?;
            }
            if info & 0x20 != 0 {
                self.string()?;
            }
        }
        self.content(content_ref)
    }

    fn update(&mut self) -> Check {
        // Struct groups: each at least a count, a client and a clock.
        for _ in 0..self.count(3)? {
            // Structs: each at least an info byte and one more.
            let structs = self.count(2)?;
            self.spend(structs)?;
            self.var_uint()?; // client
            let mut clock = self.u32()?;
            for _ in 0..structs {
                let length = self.structure()?;
                clock = clock.checked_add(length).ok_or(Malformed)?;
            }
        }
        // The delete set: clients, each with (clock, length) ranges.
        for _ in 0..self.count(2)? {
            self.var_uint()?; // client
            let ranges = self.count(2)?;
            self.spend(ranges)?;
            for _ in 0..ranges {
                let clock = self.u32()?;
                let length = self.u32()?;
                clock.checked_add(length).ok_or(Malformed)?;
            }
        }
        // Yjs ignores anything after the delete set; so do we.
        Ok(())
    }
}

/// Whether `update` is a well-formed Yjs v1 update (see the module docs for what that means).
pub fn is_valid_update(update: &[u8]) -> bool {
    Reader {
        bytes: update,
        budget: MAX_ITEMS,
    }
    .update()
    .is_ok()
}

// --- JSON.parse's grammar (RFC 8259), on UTF-8 that is already known to be valid ----------

struct Json<'a> {
    bytes: &'a [u8],
    at: usize,
}

fn json(bytes: &[u8]) -> Check {
    let mut p = Json { bytes, at: 0 };
    p.ws();
    p.value(0)?;
    p.ws();
    if p.at == bytes.len() {
        Ok(())
    } else {
        Err(Malformed)
    }
}

impl Json<'_> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.at).copied()
    }

    fn bump(&mut self) {
        self.at = self.at.saturating_add(1);
    }

    fn eat(&mut self, b: u8) -> bool {
        if self.peek() == Some(b) {
            self.bump();
            true
        } else {
            false
        }
    }

    fn ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.bump();
        }
    }

    fn literal(&mut self, word: &[u8]) -> Check {
        let end = self.at.checked_add(word.len()).ok_or(Malformed)?;
        if self.bytes.get(self.at..end) == Some(word) {
            self.at = end;
            Ok(())
        } else {
            Err(Malformed)
        }
    }

    fn digits(&mut self) -> usize {
        let start = self.at;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.bump();
        }
        self.at.saturating_sub(start)
    }

    fn number(&mut self) -> Check {
        self.eat(b'-');
        match self.peek() {
            Some(b'0') => self.bump(),
            Some(b'1'..=b'9') => {
                self.digits();
            }
            _ => return Err(Malformed),
        }
        if self.eat(b'.') && self.digits() == 0 {
            return Err(Malformed);
        }
        if self.eat(b'e') || self.eat(b'E') {
            if !self.eat(b'+') {
                self.eat(b'-');
            }
            if self.digits() == 0 {
                return Err(Malformed);
            }
        }
        Ok(())
    }

    fn string(&mut self) -> Check {
        if !self.eat(b'"') {
            return Err(Malformed);
        }
        loop {
            match self.peek().ok_or(Malformed)? {
                b'"' => {
                    self.bump();
                    return Ok(());
                }
                b'\\' => {
                    self.bump();
                    match self.peek().ok_or(Malformed)? {
                        b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => self.bump(),
                        b'u' => {
                            self.bump();
                            for _ in 0..4 {
                                if !self.peek().is_some_and(|b| b.is_ascii_hexdigit()) {
                                    return Err(Malformed);
                                }
                                self.bump();
                            }
                        }
                        _ => return Err(Malformed),
                    }
                }
                0x00..=0x1f => return Err(Malformed),
                _ => self.bump(),
            }
        }
    }

    fn value(&mut self, depth: u32) -> Check {
        if depth > MAX_DEPTH {
            return Err(Malformed);
        }
        let deeper = depth.saturating_add(1);
        match self.peek().ok_or(Malformed)? {
            b'{' => {
                self.bump();
                self.ws();
                if self.eat(b'}') {
                    return Ok(());
                }
                loop {
                    self.ws();
                    self.string()?;
                    self.ws();
                    if !self.eat(b':') {
                        return Err(Malformed);
                    }
                    self.ws();
                    self.value(deeper)?;
                    self.ws();
                    if self.eat(b'}') {
                        return Ok(());
                    }
                    if !self.eat(b',') {
                        return Err(Malformed);
                    }
                }
            }
            b'[' => {
                self.bump();
                self.ws();
                if self.eat(b']') {
                    return Ok(());
                }
                loop {
                    self.ws();
                    self.value(deeper)?;
                    self.ws();
                    if self.eat(b']') {
                        return Ok(());
                    }
                    if !self.eat(b',') {
                        return Err(Malformed);
                    }
                }
            }
            b'"' => self.string(),
            b't' => self.literal(b"true"),
            b'f' => self.literal(b"false"),
            b'n' => self.literal(b"null"),
            _ => self.number(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_grammar() {
        for ok in [
            "0",
            "-0",
            "1.5e10",
            "-12.0E-3",
            "\"a\\u00e9\\n\"",
            "[]",
            "{}",
            " [1, {\"a\": null}] ",
            "true",
            "\"\\ud800\"",
            "\"é\"",
        ] {
            assert!(json(ok.as_bytes()).is_ok(), "{ok}");
        }
        for bad in [
            "",
            "01",
            "1.",
            ".5",
            "+1",
            "1e",
            "[1,]",
            "{\"a\"}",
            "{a:1}",
            "'a'",
            "\"\u{1}\"",
            "nul",
            "[1] x",
            "\"\\x\"",
            "\"\\u12\"",
            "NaN",
            "\u{feff}1",
        ] {
            assert!(json(bad.as_bytes()).is_err(), "{bad}");
        }
        let deep = "[".repeat(200) + &"]".repeat(200);
        assert!(json(deep.as_bytes()).is_err());
    }

    #[test]
    fn varints_have_limits() {
        assert!(
            Reader {
                budget: 0,
                bytes: &[0x7f]
            }
            .var_uint()
            .is_ok()
        );
        let max = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f]; // 2^53 - 1
        assert_eq!(
            Reader {
                budget: 0,
                bytes: &max
            }
            .var_uint()
            .ok(),
            Some(MAX_SAFE_INTEGER)
        );
        let over = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10]; // 2^53
        assert!(
            Reader {
                budget: 0,
                bytes: &over
            }
            .var_uint()
            .is_err()
        );
        assert!(
            Reader {
                budget: 0,
                bytes: &[0x80; 9]
            }
            .var_uint()
            .is_err()
        );
        assert!(
            Reader {
                budget: 0,
                bytes: &[0x80]
            }
            .var_uint()
            .is_err()
        );
    }
}
