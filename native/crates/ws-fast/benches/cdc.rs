//! C++ FastCDC vs the pure-Rust reference: `cargo bench -p ws-fast --features cpp`.
#![allow(clippy::unwrap_used, missing_docs)]

use criterion::{BenchmarkId, Criterion, Throughput, criterion_group, criterion_main};
use std::hint::black_box;
use ws_fast::{Backend, CdcParams, chunks};

fn noise(len: usize) -> Vec<u8> {
    let mut seed = 0x9E37_79B9_7F4A_7C15u64;
    (0..len)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed as u8
        })
        .collect()
}

fn bench(c: &mut Criterion) {
    let data = noise(16 << 20);
    let p = CdcParams::attachments();
    let mut group = c.benchmark_group("fastcdc-16MiB");
    group.throughput(Throughput::Bytes(data.len() as u64));
    group.sample_size(30);
    let backends = [
        ("rust", Backend::Rust),
        #[cfg(feature = "cpp")]
        ("cpp", Backend::Native),
    ];
    for (name, backend) in backends {
        group.bench_with_input(
            BenchmarkId::from_parameter(name),
            &backend,
            |b, &backend| {
                b.iter(|| chunks(&p, black_box(&data), backend).count());
            },
        );
    }
    group.finish();
}

criterion_group!(benches, bench);
criterion_main!(benches);
