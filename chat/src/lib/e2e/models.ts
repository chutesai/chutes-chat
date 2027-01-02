/**
 * The models the chat runs end-to-end encrypted, and the chute each one is, carried in the bundle: the backend's
 * model catalog is only a hint, so a changed chute id needs a reviewed release, and our servers can't point a model
 * at another chute. A TEE model that is not here is never sent in plaintext either: it shows as unavailable until a
 * release adds it.
 *
 * Source, as of 2027-01-01T21:51Z: llm.chutes.ai/v1/models (`chute_id`, `confidential_compute: true`) and
 * api.chutes.ai/chutes/{id}, every chute owned by `chutes` with `tee: true` and external egress off.
 * chat/scripts/tee-models-check.mjs computes that set from the live sources and compares it with this map (`--write`
 * updates the map and this line's time).
 */

export const E2E_MODELS: Readonly<Record<string, string>> = Object.freeze({
  'Qwen/Qwen3.6-27B-TEE': '7aa5e899-c0ba-5482-af48-d3f31d635c9f',
  'google/gemma-4-26B-A4B-it-TEE': 'b7b1b4f3-284f-52f6-99c1-65097fab1ad5',
  'google/gemma-4-31B-turbo-TEE': '42ee92ba-a537-5a73-8741-876067750db7',
  'Qwen/Qwen3.8-27B-TEE': '9ecb73cc-909b-5334-9cd8-74985945cff5',
  'Qwen/Qwen3.5-27B-TEE': 'd24fc0ce-25e3-5377-8e8a-af99ee9bb70d',
  'Qwen/Qwen4-35B-A3B-TEE': 'f4b3e1af-1a2d-5791-b824-9e2432cb6d3e',
  'thinkingmachines/Inkling-2-Mini-TEE': '05541a55-e5aa-5b4e-baaa-afe391d06f0a',
  'orcarouter/Qwen3.8-27B-Uncensored-TEE': 'efb78c51-998a-5b4b-b9cc-2242b7ae87e9',
  'coder3101/gemma-4-31B-it-heretic-TEE': '9643396e-db40-50b0-96ae-af7c26469fa2',
  'zai-org/GLM-5.1-TEE': 'b048fe26-0352-5c46-acf7-335e527e7f3d',
  'deepseek-ai/DeepSeek-V4.1-Flash-1214-TEE': '567d2b06-2bd7-5df8-9d45-a4164743116c',
  'dealignai/DeepSeek-V4.1-Flash-1214-UNCENSORED-TEE': '21bde615-9ded-5c1b-8252-1c5eb5bb270a',
  'dealignai/GLM-5.3-Flash-UNCENSORED-TEE': 'c8fe05ec-7a34-571d-9808-4cd64fc8316e',
  'Amazon-FMR/Ergo-TEE': '53acf3b1-e0a0-5a20-940e-a3972b14d68f',
  'zai-org/GLM-5.2-TEE': '08901219-159f-55a7-87cf-9d0d02744668',
  'moonshotai/Kimi-K3-TEE': '0bb5d4c2-b5da-587d-b88e-62b4839028ec',
  'sn120/SN120-I-9B-TEE': 'b79ce8ea-7824-5e2e-8483-aa82c6d3ee68',
  'Qwen/Qwen3-30B-A3B-Instruct-2507-TEE': 'dbccddac-c54f-5c07-b045-1ae2f047a046',
  'Qwen/Qwen3-Coder-Next-TEE': '6320ab82-9e94-5d63-8e38-d136f61dc157',
  'Qwen/Qwen3-VL-30B-A3B-Instruct-TEE': '1d870217-49c4-5575-b5c6-90835eb3bcac',
  'deepseek-ai/DeepSeek-V3.2-TEE': '398651e1-5f85-5e50-a513-7c5324e8e839',
  'meta/Muse-Glimmer-1.5-30B-TEE': '9b19afbc-2930-55eb-b919-6d53829f09cf',
  'mistralai/Mistral-Nemo-Instruct-2407-TEE': '35fa4662-e620-5fe1-836f-7852445b7b53',
  'moonshotai/Kimi-K3.1-Pro-TEE': 'fc087156-7968-52d0-9b3c-c441b93d1277',
  'openai/gpt-oss-120b-TEE': '8f3bb827-b9e6-5487-88bc-ee8f0c6f5810',
  'tencent/Hy4.1-Flash-TEE': '9cc337f5-986e-56da-9841-ef2be117bef7',
  'zai-org/GLM-5.4-TEE': '8d10b640-00e1-509d-bee1-5f24e778d34a',
})

/** An image model the chat calls end-to-end encrypted (the backend's image allowlist). */
export interface E2EImageModel {
  id: string
  name: string
  chuteId: string
  kind: 'generate' | 'edit'
  path: '/generate' | '/edit'
  minSize: number
  maxSize: number
  defaultSize: number
  inputField?: 'image_b64s' | 'image_b64'
  maxInputs: number
  promptMaxLength?: number
}

export const E2E_IMAGE_MODELS: readonly E2EImageModel[] = Object.freeze([
  { id: 'z-image-turbo', name: 'Z-Image Turbo', chuteId: '2cc39ac2-4e9f-50de-849f-e99e45729396', kind: 'generate', path: '/generate', minSize: 576, maxSize: 2048, defaultSize: 1024, maxInputs: 0, promptMaxLength: 1200 },
  { id: 'Qwen-Image-TEE', name: 'Qwen Image', chuteId: 'c5cbd4df-7460-502b-a9f1-01071c670692', kind: 'generate', path: '/generate', minSize: 128, maxSize: 2048, defaultSize: 1024, maxInputs: 0 },
  { id: 'hunyuan-image-3-TEE', name: 'HunyuanImage 3', chuteId: '37770350-3821-541b-808f-af7131c25c9b', kind: 'generate', path: '/generate', minSize: 256, maxSize: 2048, defaultSize: 1024, maxInputs: 0 },
  { id: 'Qwen-Image-Edit-2511', name: 'Qwen Image Edit', chuteId: '968bd316-f8da-52f0-a314-c985467934d6', kind: 'edit', path: '/generate', minSize: 128, maxSize: 2048, defaultSize: 1024, inputField: 'image_b64s', maxInputs: 3 },
  { id: 'hunyuan-image-3-TEE', name: 'HunyuanImage 3 (edit)', chuteId: '37770350-3821-541b-808f-af7131c25c9b', kind: 'edit', path: '/edit', minSize: 256, maxSize: 2048, defaultSize: 1024, inputField: 'image_b64', maxInputs: 1 },
] satisfies E2EImageModel[])

/** Test builds (the Playwright harness's stub API) add the stub's chutes; a real build never has this. */
const TEST_MODELS: Record<string, string> =
  import.meta.env.PUBLIC_CHAT_E2E_TEST_ATTEST === '1'
    ? {
        'stub/model-TEE': '6a4c2d8e-1b3f-4c5d-8e9f-0a1b2c3d4e5f',
        // chat/e2e/stub/attest_signer.py: unsigned evidence, and evidence that binds another key than the listed one.
        'stub/other-TEE': '7b5d3e9f-2c4a-4d6e-9fa0-1b2c3d4e5f60',
        'stub/swapped-TEE': '5c3d2e1f-0000-4000-8000-0000000000b1',
      }
    : {}

/** The chute a model runs end-to-end encrypted on, or null when the bundle doesn't name one. */
export function e2eChuteFor(model: string | null | undefined): string | null {
  if (!model) return null
  return Object.prototype.hasOwnProperty.call(E2E_MODELS, model)
    ? E2E_MODELS[model]!
    : Object.prototype.hasOwnProperty.call(TEST_MODELS, model)
      ? TEST_MODELS[model]!
      : null
}

export function e2eImageModel(id: string | null | undefined, kind: 'generate' | 'edit'): E2EImageModel | null {
  return E2E_IMAGE_MODELS.find((model) => model.id === id && model.kind === kind) ?? null
}

/** The first image model of `kind` (the backend's fallback order) that `available` (its live list) names. */
export function defaultE2EImageModel(kind: 'generate' | 'edit', available?: readonly string[] | null): E2EImageModel | null {
  const candidates = E2E_IMAGE_MODELS.filter((model) => model.kind === kind)
  if (available?.length) return candidates.find((model) => available.includes(model.id)) ?? null
  return candidates[0] ?? null
}
