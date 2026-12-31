// Standalone CPU check: cl /std:c++20 /EHsc examples/uniform-ring-check.cpp
#include "../addon/uniform_ring.h"
#include <algorithm>
#include <array>
#include <cassert>
#include <cstdio>
#include <random>

int main() {
    UniformEntry u;
    u.data.resize(256);
    uint32_t word = 0x80000000;
    u.write(4, &word, sizeof word);
    u.write(4, &word, sizeof word);
    assert(u.version == 2 && u.data[7] == 128);
    word = 0;
    u.write(4, &word, sizeof word);
    assert(u.version == 3);

    UniformRing ring;
    UniformStats stats;
    // Model the actual bytes and descriptors independently of the reuse decisions.
    std::array<uint64_t, 512> heap{};
    std::array<std::pair<size_t, size_t>, 128> descriptors{};
    size_t slot = 0, offset = 0, copies = 0, writes = 0;
    auto frame = [&] {
        ring.reclaim(slot);
        slot = offset = 0;
    };
    auto upload = [&](size_t blocks, uint64_t token, bool fault = false) {
        const std::pair range{offset, blocks};
        ring.upload(slot, offset * 256, blocks * 256, token, stats, [&] {
            ++copies;
            std::fill_n(heap.begin() + offset, blocks, token);
        }, [&] {
            if (fault) throw 1;
            ++writes;
            descriptors[slot] = range;
        });
        assert(descriptors[slot] == range);
        ++slot;
        for (size_t i = 0; i < blocks; ++i) assert(heap[offset++] == token);
    };
    upload(1, 1);
    frame();
    frame();
    upload(1, 1);
    assert(copies == 1 && writes == 1 && stats.reuseBytes == 256);
    frame();
    upload(1, 2);
    assert(copies == 2 && writes == 1 && stats.descriptorReuses == 2);
    frame();
    try { upload(2, 3, true); assert(false); } catch (int) { ++slot; }
    frame();
    upload(1, 2);
    assert(copies == 4 && writes == 2);
    std::mt19937 rng(91);
    for (size_t k = 0; k < 20000; ++k) {
        frame();
        bool args = false;
        const auto count = rng() % 100;
        for (size_t i = 0; i < count; ++i) {
            if (rng() % 151 == 0) {
                ring.replaceBuffer();
                heap.fill(0);
                descriptors.fill({});
                offset = 0;
                args = false;
            }
            if (rng() % 3 == 0) {
                if (!args) {
                    ring.args(slot);
                    descriptors[slot++] = {};
                    args = true;
                }
                for (auto n = 1 + rng() % 4; n; --n) heap[offset++] = 0;
            } else {
                upload(1 + rng() % 3, 1 + rng() % 8);
            }
        }
    }
    std::printf("CPU model passed, copies=%zu writes=%zu savedBytes=%llu reusedCBVs=%llu\n",
        copies, writes, stats.reuseBytes, stats.descriptorReuses);
}
