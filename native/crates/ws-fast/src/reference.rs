//! Pure-Rust FastCDC, the same algorithm and table as fast/src/fastcdc.cpp.

use crate::RawParams;

const fn splitmix64(state: u64) -> (u64, u64) {
    let state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let mut z = state;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    (state, z ^ (z >> 31))
}

/// The gear table: splitmix64 from the seed "WSCDC1".
#[allow(clippy::indexing_slicing)] // const context; `i < 256` is the loop condition
pub const GEAR: [u64; 256] = {
    let mut gear = [0u64; 256];
    let mut state = 0x5753_4344_4331_0000u64;
    let mut i = 0;
    while i < 256 {
        let (s, z) = splitmix64(state);
        state = s;
        gear[i] = z;
        i += 1;
    }
    gear
};

const fn top_bits(bits: u32) -> u64 {
    match bits {
        0 => 0,
        64.. => u64::MAX,
        b => u64::MAX << 64u32.saturating_sub(b),
    }
}

pub(crate) const MIN_SIZE_FLOOR: u32 = 64;
pub(crate) const AVG_SIZE_FLOOR: u32 = 256;
pub(crate) const MAX_SIZE_CEIL: u32 = 1 << 30;

/// Checked parameters, the same rule as `ws_cdc_params_init`.
pub(crate) fn params(min: u32, avg: u32, max: u32) -> Option<RawParams> {
    let ok = min >= MIN_SIZE_FLOOR
        && avg >= AVG_SIZE_FLOOR
        && avg.is_power_of_two()
        && min < avg
        && avg < max
        && max <= MAX_SIZE_CEIL;
    ok.then(|| raw_params(min, avg, max))
}

/// Parameters without the size checks, for sizes valid by construction.
pub(crate) fn raw_params(min: u32, avg: u32, max: u32) -> RawParams {
    let bits = avg.trailing_zeros();
    RawParams {
        min_size: min,
        avg_size: avg,
        max_size: max,
        mask_small: top_bits(bits.saturating_add(2)),
        mask_large: top_bits(bits.saturating_sub(2)),
    }
}

fn scan(data: &[u8], mask: u64, hash: &mut u64) -> Option<usize> {
    data.iter().position(|&b| {
        // A u8 index into a 256-entry table: the check folds away.
        let g = GEAR.get(usize::from(b)).copied().unwrap_or(0);
        *hash = (*hash << 1).wrapping_add(g);
        *hash & mask == 0
    })
}

pub(crate) fn cut(p: &RawParams, data: &[u8], last: bool) -> usize {
    let len = data.len();
    let min = p.min_size as usize;
    let max = p.max_size as usize;
    if len == 0 {
        return 0;
    }
    if len <= min {
        return if last { len } else { 0 };
    }
    let end = len.min(max);
    let normal = end.min(p.avg_size as usize);
    let mut hash = 0u64;
    if let Some(i) = data
        .get(min..normal)
        .and_then(|d| scan(d, p.mask_small, &mut hash))
    {
        return min.saturating_add(i).saturating_add(1);
    }
    if let Some(i) = data
        .get(normal..end)
        .and_then(|d| scan(d, p.mask_large, &mut hash))
    {
        return normal.saturating_add(i).saturating_add(1);
    }
    if end == max || last { end } else { 0 }
}
