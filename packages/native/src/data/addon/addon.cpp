// N-API addon for the data world: LoadLibrary DLLs compiled from systems and run them in parallel over SharedArrayBuffer columns.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <napi.h>

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

using RunFn = void (*)(void** cols, const int32_t* mask, int32_t req, int start, int end, float dt, const double* params, uint32_t seed, uint32_t tick);

struct LoadedDll {
  HMODULE mod = nullptr;
  RunFn fn = nullptr;
};

struct Job {
  RunFn fn = nullptr;
  void** cols = nullptr;
  const int32_t* mask = nullptr;
  int32_t req = 0;
  int count = 0;
  float dt = 0.0f;
  const double* params = nullptr;
  uint32_t seed = 0;
  uint32_t tick = 0;
};

class ThreadPool {
public:
  explicit ThreadPool(int totalThreads) : total_(std::max(1, totalThreads)) {
    int workers = total_ - 1;
    threads_.reserve(workers);
    for (int w = 0; w < workers; w++) {
      threads_.emplace_back([this, w]() { workerLoop(w + 1); });
    }
  }

  ~ThreadPool() { shutdown(); }

  void shutdown() {
    {
      std::lock_guard<std::mutex> lk(mu_);
      if (stop_) return;
      stop_ = true;
      gen_++;
    }
    cv_.notify_all();
    for (auto& t : threads_) {
      if (t.joinable()) t.join();
    }
    threads_.clear();
  }

  int threadCount() const { return total_; }

  void run(const Job& j) {
    if (j.count <= 0) return;
    if (total_ <= 1 || j.count < 4096) {
      j.fn(j.cols, j.mask, j.req, 0, j.count, j.dt, j.params, j.seed, j.tick);
      return;
    }

    int workers = total_ - 1;
    {
      std::lock_guard<std::mutex> lk(mu_);
      job_ = j;
      remaining_.store(workers, std::memory_order_relaxed);
      gen_++;
    }
    cv_.notify_all();

    // Main thread executes chunk 0
    int chunk = (j.count + total_ - 1) / total_;
    int end0 = std::min(chunk, j.count);
    j.fn(j.cols, j.mask, j.req, 0, end0, j.dt, j.params, j.seed, j.tick);

    if (remaining_.load(std::memory_order_acquire) > 0) {
      std::unique_lock<std::mutex> lk(doneMu_);
      doneCv_.wait(lk, [this]() { return remaining_.load(std::memory_order_acquire) == 0; });
    }
  }

private:
  void workerLoop(int id) {
    uint64_t seen = 0;
    while (true) {
      Job j;
      {
        std::unique_lock<std::mutex> lk(mu_);
        cv_.wait(lk, [this, seen]() { return gen_ != seen; });
        if (stop_) return;
        seen = gen_;
        j = job_;
      }
      int chunk = (j.count + total_ - 1) / total_;
      int start = id * chunk;
      int end = std::min(start + chunk, j.count);
      if (start < end) {
        j.fn(j.cols, j.mask, j.req, start, end, j.dt, j.params, j.seed, j.tick);
      }
      if (remaining_.fetch_sub(1, std::memory_order_acq_rel) == 1) {
        std::lock_guard<std::mutex> lk(doneMu_);
        doneCv_.notify_one();
      }
    }
  }

  int total_;
  std::vector<std::thread> threads_;
  std::mutex mu_;
  std::condition_variable cv_;
  std::mutex doneMu_;
  std::condition_variable doneCv_;
  uint64_t gen_ = 0;
  bool stop_ = false;
  Job job_;
  std::atomic<int> remaining_{0};
};

struct AddonState {
  ThreadPool pool;
  std::vector<LoadedDll> dlls;
  AddonState() : pool(static_cast<int>(std::thread::hardware_concurrency())) {}
  ~AddonState() {
    pool.shutdown();
    for (auto& d : dlls) {
      if (d.mod) FreeLibrary(d.mod);
    }
  }
};

static std::wstring utf8ToWide(const std::string& s) {
  if (s.empty()) return {};
  int len = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
  std::wstring out(len, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), len);
  return out;
}

// Returns the data pointer of a TypedArray, or throws when val is not one or holds fewer than minElems elements.
// Why: a bad pointer or short column would be handed to the compiled system and read/write out of bounds.
static void* getTypedArrayPtr(napi_env env, napi_value val, size_t minElems, const char* what) {
  napi_typedarray_type type;
  size_t length = 0;
  void* data = nullptr;
  napi_status st = napi_get_typedarray_info(env, val, &type, &length, &data, nullptr, nullptr);
  if (st != napi_ok) { // an empty array may legitimately have a null data pointer
    throw Napi::Error::New(env, std::string("exec: ") + what + " is not a TypedArray");
  }
  if (length < minElems) {
    throw Napi::Error::New(env, std::string("exec: ") + what + " has " + std::to_string(length) + " elements, need at least " + std::to_string(minElems));
  }
  return data;
}

static Napi::Value LoadDll(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  auto* state = static_cast<AddonState*>(info.Data());
  std::string path = info[0].As<Napi::String>().Utf8Value();
  std::wstring wpath = utf8ToWide(path);

  HMODULE mod = LoadLibraryW(wpath.c_str());
  if (!mod) {
    throw Napi::Error::New(env, "LoadLibraryW failed for " + path + " (err=" + std::to_string(GetLastError()) + ")");
  }
  auto fn = reinterpret_cast<RunFn>(GetProcAddress(mod, "run"));
  if (!fn) {
    FreeLibrary(mod);
    throw Napi::Error::New(env, "GetProcAddress('run') failed for " + path);
  }
  int handle = static_cast<int>(state->dlls.size());
  state->dlls.push_back({mod, fn});
  return Napi::Number::New(env, handle);
}

static void UnloadDll(const Napi::CallbackInfo& info) {
  auto* state = static_cast<AddonState*>(info.Data());
  int handle = info[0].As<Napi::Number>().Int32Value();
  if (handle >= 0 && handle < static_cast<int>(state->dlls.size())) {
    auto& d = state->dlls[handle];
    if (d.mod) {
      FreeLibrary(d.mod);
      d.mod = nullptr;
      d.fn = nullptr;
    }
  }
}

static void ExecDll(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  auto* state = static_cast<AddonState*>(info.Data());
  int handle = info[0].As<Napi::Number>().Int32Value();
  if (handle < 0 || handle >= static_cast<int>(state->dlls.size()) || !state->dlls[handle].fn) {
    throw Napi::Error::New(env, "Invalid native system handle");
  }

  Napi::Array colsArr = info[1].As<Napi::Array>();
  uint32_t ncol = colsArr.Length();
  void* stackCols[64];
  std::vector<void*> heapCols;
  void** colPtrs = stackCols;
  if (ncol > 64) {
    heapCols.resize(ncol);
    colPtrs = heapCols.data();
  }
  int count = info[4].As<Napi::Number>().Int32Value();
  if (count < 0) throw Napi::Error::New(env, "exec: count must not be negative");
  size_t n = static_cast<size_t>(count);
  for (uint32_t i = 0; i < ncol; i++) {
    colPtrs[i] = getTypedArrayPtr(env, colsArr.Get(i), n, ("column " + std::to_string(i)).c_str());
  }

  const auto* mask = static_cast<const int32_t*>(getTypedArrayPtr(env, info[2], n, "mask"));
  int32_t req = info[3].As<Napi::Number>().Int32Value();
  float dt = info[5].As<Napi::Number>().FloatValue();

  const auto* params = static_cast<const double*>(getTypedArrayPtr(env, info[6], 0, "params"));
  uint32_t seed = info[7].As<Napi::Number>().Uint32Value();
  uint32_t tick = info[8].As<Napi::Number>().Uint32Value();

  Job j{state->dlls[handle].fn, colPtrs, mask, req, count, dt, params, seed, tick};
  state->pool.run(j);
}

static Napi::Value GetThreadCount(const Napi::CallbackInfo& info) {
  auto* state = static_cast<AddonState*>(info.Data());
  return Napi::Number::New(info.Env(), state->pool.threadCount());
}

static Napi::Object Init(Napi::Env env, Napi::Object exports) {
  auto* state = new AddonState();
  napi_add_env_cleanup_hook(env, [](void* arg) { delete static_cast<AddonState*>(arg); }, state);

  exports.Set("load", Napi::Function::New(env, LoadDll, "load", state));
  exports.Set("unload", Napi::Function::New(env, UnloadDll, "unload", state));
  exports.Set("exec", Napi::Function::New(env, ExecDll, "exec", state));
  exports.Set("threadCount", Napi::Function::New(env, GetThreadCount, "threadCount", state));
  return exports;
}

NODE_API_MODULE(data_core_native, Init)
