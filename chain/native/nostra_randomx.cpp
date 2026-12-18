// Nostra's RandomX addon for Node (Node-API). Chain session, 16 Dec 2026. MIT; RandomX itself is tevador's, BSD-3-Clause.
//
//   hash(key, input)          light mode (256 MiB a key): what a node uses to check a block's work. Any thread.
//   mineSetup(key, threads)   builds the fast-mode dataset (2,080 MiB) for a key, with that many threads. Blocks for seconds.
//   mineHash(key, input)      fast mode on that dataset: what a miner uses. Throws if the dataset is for another key.
//   info()                    { jit, hardAes }
//
// Keys are 1 to 64 bytes (Nostra uses a 32-byte block id; RandomX's own test vectors use short texts). At most two light caches
// are kept: around a key change, both keys are in use.
#include "napi-min.h"
#include "randomx.h"
#include <atomic>
#include <cstring>
#include <mutex>
#include <shared_mutex>
#include <thread>
#include <vector>

namespace {

const size_t KEY = 64; // the longest key taken

randomx_flags baseFlags() {
  randomx_flags flags = randomx_get_flags();
#if defined(__aarch64__) || defined(__x86_64__) || defined(_M_X64)
  flags = (randomx_flags)(flags | RANDOMX_FLAG_JIT);
#endif
#if defined(__APPLE__)
  flags = (randomx_flags)(flags | RANDOMX_FLAG_SECURE); // macOS on Apple silicon allows no page both writable and executable
#endif
  return flags;
}
const randomx_flags FLAGS = baseFlags();

struct Light {
  uint8_t key[KEY];
  size_t length = 0;
  randomx_cache *cache = nullptr;
  uint64_t used = 0;
};
std::shared_mutex lightLock; // shared while hashing, exclusive while a cache is replaced
Light lights[2];
uint64_t ticks = 0;

std::shared_mutex fastLock;
uint8_t fastKey[KEY];
size_t fastLength = 0;
randomx_dataset *dataset = nullptr;
bool fastReady = false;
std::atomic<uint64_t> fastGeneration{0};

struct FastVm {
  randomx_vm *vm = nullptr;
  uint64_t generation = 0;
  ~FastVm() { if (vm) randomx_destroy_vm(vm); }
};
thread_local FastVm fastVm;

napi_value fail(napi_env env, const char *message) {
  napi_throw_error(env, nullptr, message);
  return nullptr;
}

bool bytes(napi_env env, napi_value value, const uint8_t **data, size_t *length) {
  bool typed = false;
  if (napi_is_typedarray(env, value, &typed) != 0 || !typed) return false;
  int type = 0;
  void *raw = nullptr;
  if (napi_get_typedarray_info(env, value, &type, length, &raw, nullptr, nullptr) != 0) return false;
  if (type != 1) return false; // napi_uint8_array (Buffer is one too)
  *data = static_cast<const uint8_t *>(raw);
  return true;
}

napi_value result(napi_env env, const uint8_t *hash) {
  napi_value out = nullptr;
  napi_create_buffer_copy(env, RANDOMX_HASH_SIZE, hash, nullptr, &out);
  return out;
}

Light *findLight(const uint8_t *key, size_t length) {
  for (auto &light : lights) if (light.cache && light.length == length && std::memcmp(light.key, key, length) == 0) return &light;
  return nullptr;
}

napi_value Hash(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const uint8_t *key, *input;
  size_t keyLength, inputLength;
  if (argc < 2 || !bytes(env, argv[0], &key, &keyLength) || keyLength < 1 || keyLength > KEY || !bytes(env, argv[1], &input, &inputLength))
    return fail(env, "hash(key, input): a key of 1 to 64 bytes and the input, as Uint8Arrays");
  uint8_t hash[RANDOMX_HASH_SIZE];
  auto calculate = [&](Light *light) -> napi_value {
    randomx_vm *vm = randomx_create_vm(FLAGS, light->cache, nullptr);
    if (!vm) return fail(env, "RandomX: no virtual machine");
    randomx_calculate_hash(vm, input, inputLength, hash);
    randomx_destroy_vm(vm);
    __atomic_store_n(&light->used, __atomic_add_fetch(&ticks, 1, __ATOMIC_RELAXED), __ATOMIC_RELAXED);
    return result(env, hash);
  };
  {
    std::shared_lock<std::shared_mutex> reading(lightLock);
    if (Light *light = findLight(key, keyLength)) return calculate(light);
  }
  // Not cached: make the cache, and hash while still holding the lock, so another key can't push it out in between (with
  // more keys in use than caches, they would otherwise keep replacing each other).
  std::unique_lock<std::shared_mutex> writing(lightLock);
  Light *light = findLight(key, keyLength);
  if (!light) {
    light = lights[0].used <= lights[1].used ? &lights[0] : &lights[1];
    if (!light->cache) light->cache = randomx_alloc_cache(FLAGS);
    if (!light->cache) return fail(env, "RandomX: not enough memory for a cache (256 MiB)");
    randomx_init_cache(light->cache, key, keyLength);
    std::memcpy(light->key, key, keyLength);
    light->length = keyLength;
  }
  return calculate(light);
}

napi_value MineSetup(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const uint8_t *key;
  size_t keyLength;
  uint32_t threads = 1;
  if (argc < 1 || !bytes(env, argv[0], &key, &keyLength) || keyLength < 1 || keyLength > KEY) return fail(env, "mineSetup(key, threads): a key of 1 to 64 bytes");
  if (argc > 1) napi_get_value_uint32(env, argv[1], &threads);
  if (threads < 1) threads = 1;
  std::unique_lock<std::shared_mutex> writing(fastLock);
  napi_value ok = nullptr;
  if (fastReady && fastLength == keyLength && std::memcmp(fastKey, key, keyLength) == 0) { napi_get_boolean(env, true, &ok); return ok; }
  const randomx_flags fast = (randomx_flags)(FLAGS | RANDOMX_FLAG_FULL_MEM);
  if (!dataset) dataset = randomx_alloc_dataset(fast);
  if (!dataset) return fail(env, "RandomX: not enough memory for the dataset (2,080 MiB)");
  randomx_cache *cache = randomx_alloc_cache(FLAGS);
  if (!cache) return fail(env, "RandomX: not enough memory for a cache (256 MiB)");
  randomx_init_cache(cache, key, keyLength);
  const unsigned long items = randomx_dataset_item_count();
  std::vector<std::thread> workers;
  for (uint32_t i = 0; i < threads; i++) {
    const unsigned long start = items * i / threads, end = items * (i + 1) / threads;
    workers.emplace_back([cache, start, end] { randomx_init_dataset(dataset, cache, start, end - start); });
  }
  for (auto &worker : workers) worker.join();
  randomx_release_cache(cache);
  std::memcpy(fastKey, key, keyLength);
  fastLength = keyLength;
  fastReady = true;
  fastGeneration++;
  napi_get_boolean(env, true, &ok);
  return ok;
}

napi_value MineHash(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const uint8_t *key, *input;
  size_t keyLength, inputLength;
  if (argc < 2 || !bytes(env, argv[0], &key, &keyLength) || keyLength < 1 || keyLength > KEY || !bytes(env, argv[1], &input, &inputLength))
    return fail(env, "mineHash(key, input): a key of 1 to 64 bytes and the input, as Uint8Arrays");
  std::shared_lock<std::shared_mutex> reading(fastLock);
  if (!fastReady || fastLength != keyLength || std::memcmp(fastKey, key, keyLength) != 0) return fail(env, "RandomX: the dataset is for another key");
  if (!fastVm.vm || fastVm.generation != fastGeneration.load()) {
    if (fastVm.vm) randomx_destroy_vm(fastVm.vm);
    fastVm.vm = randomx_create_vm((randomx_flags)(FLAGS | RANDOMX_FLAG_FULL_MEM), nullptr, dataset);
    fastVm.generation = fastGeneration.load();
    if (!fastVm.vm) return fail(env, "RandomX: no virtual machine");
  }
  uint8_t hash[RANDOMX_HASH_SIZE];
  randomx_calculate_hash(fastVm.vm, input, inputLength, hash);
  return result(env, hash);
}

napi_value Info(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value jit = nullptr, aes = nullptr;
  napi_get_boolean(env, (FLAGS & RANDOMX_FLAG_JIT) != 0, &jit);
  napi_get_boolean(env, (FLAGS & RANDOMX_FLAG_HARD_AES) != 0, &aes);
  napi_property_descriptor props[] = {
    { "jit", nullptr, nullptr, nullptr, nullptr, jit, napi_enumerable, nullptr },
    { "hardAes", nullptr, nullptr, nullptr, nullptr, aes, napi_enumerable, nullptr },
  };
  napi_value out = nullptr;
  napi_create_object(env, &out);
  napi_define_properties(env, out, 2, props);
  return out;
}

} // namespace

#if defined(_WIN32)
#define NOSTRA_EXPORT extern "C" __declspec(dllexport)
#else
#define NOSTRA_EXPORT extern "C" __attribute__((visibility("default")))
#endif

NOSTRA_EXPORT napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  napi_property_descriptor props[] = {
    { "hash", nullptr, Hash, nullptr, nullptr, nullptr, napi_enumerable, nullptr },
    { "mineSetup", nullptr, MineSetup, nullptr, nullptr, nullptr, napi_enumerable, nullptr },
    { "mineHash", nullptr, MineHash, nullptr, nullptr, nullptr, napi_enumerable, nullptr },
    { "info", nullptr, Info, nullptr, nullptr, nullptr, napi_enumerable, nullptr },
  };
  napi_define_properties(env, exports, 4, props);
  return exports;
}

NOSTRA_EXPORT int32_t node_api_module_get_api_version_v1(void) { return 8; }
