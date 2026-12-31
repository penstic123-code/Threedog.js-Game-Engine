#pragma once
#include <array>
#include <cstddef>
#include <cstdint>
#include <vector>

// Immutable local geometry of one eligible ordinary draw. A wall can
// consume the probe budget even when none of its triangles form a quad.
struct SceneCover {
    std::array<double, 6> bounds{}; // min xyz, max xyz
    std::vector<double> faces;     // up to twelve ordered xyz quads
    bool wall = false;
};

// One projection in opaque draw order. No history across views or frames.
struct SceneCoverage {
    uint32_t sources = 0, tests = 0, hidden = 0;
    bool active() const { return !stopped; }
    bool canStamp() const { return !stopped && walls<8; }
    bool skip(const SceneCover* cover, const double* model, const double* projection,
              double width, double height, std::size_t index);
private:
    uint32_t walls = 0;
    bool stopped = false;
    // Initialized only when the first wall is actually attempted.
    std::array<double, 16 * 16> grid;
};
