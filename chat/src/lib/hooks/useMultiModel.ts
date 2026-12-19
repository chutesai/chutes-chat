import { useCallback, useMemo } from 'react'

// Multi-model config type
export interface MultiModelConfig {
  modelId: string
  requests: number
}

// Constants
export const MAX_SECONDARY_MODELS = 3
export const MAX_REQUESTS_PER_MODEL = 4
export const MAX_TOTAL_REQUESTS = 4

interface UseMultiModelOptions {
  selectedModel: string
  externalState: {
    multiModelEnabled: boolean
    setMultiModelEnabled: (enabled: boolean) => void
    primaryModelRequests: number
    setPrimaryModelRequests: (requests: number) => void
    multiModelConfig: MultiModelConfig[]
    setMultiModelConfig: (config: MultiModelConfig[]) => void
  }
  onMultiModelDisabled?: () => void
}

interface UseMultiModelReturn {
  // State
  multiModelEnabled: boolean
  primaryModelRequests: number
  multiModelConfig: MultiModelConfig[]
  secondaryRequestsTotal: number
  
  // Computed
  getTotalRequests: () => number
  
  // Actions
  setMultiModelEnabled: (enabled: boolean) => void
  setPrimaryModelRequests: (requests: number) => void
  setMultiModelConfig: (config: MultiModelConfig[]) => void
  toggleMultiModel: (enabled: boolean) => void
  updatePrimaryRequests: (requests: number) => void
  addMultiModel: (modelId: string) => void
  removeMultiModel: (modelId: string) => void
  updateMultiModelRequests: (modelId: string, requests: number) => void
  
  // Constants (exposed for components that need them)
  MAX_SECONDARY_MODELS: number
  MAX_REQUESTS_PER_MODEL: number
  MAX_TOTAL_REQUESTS: number
}

export function useMultiModel({ 
  selectedModel, 
  externalState,
  onMultiModelDisabled 
}: UseMultiModelOptions): UseMultiModelReturn {
  const { multiModelEnabled, setMultiModelEnabled, primaryModelRequests, setPrimaryModelRequests, multiModelConfig, setMultiModelConfig } = externalState!

  // Computed secondary requests total
  const secondaryRequestsTotal = useMemo(
    () => multiModelConfig.reduce((sum, config) => sum + config.requests, 0),
    [multiModelConfig]
  )

  // Get total requests
  const getTotalRequests = useCallback(() => {
    const total = primaryModelRequests + multiModelConfig.reduce((sum, config) => sum + config.requests, 0)
    return Math.min(total, MAX_TOTAL_REQUESTS)
  }, [primaryModelRequests, multiModelConfig])

  // Toggle multi-model mode
  const toggleMultiModel = useCallback((enabled: boolean) => {
    setMultiModelEnabled(enabled)
    if (!enabled) {
      setMultiModelConfig([])
      onMultiModelDisabled?.()
    }
  }, [setMultiModelEnabled, setMultiModelConfig, onMultiModelDisabled])

  // Update primary model requests
  const updatePrimaryRequests = useCallback((requests: number) => {
    const secondaryTotal = multiModelConfig.reduce((sum, config) => sum + config.requests, 0)
    const maxAllowed = Math.min(MAX_REQUESTS_PER_MODEL, Math.max(1, MAX_TOTAL_REQUESTS - secondaryTotal))
    const clamped = Math.min(Math.max(1, requests), maxAllowed)
    setPrimaryModelRequests(clamped)
  }, [multiModelConfig, setPrimaryModelRequests])

  // Add a secondary model
  const addMultiModel = useCallback((modelId: string) => {
    if (modelId === selectedModel) return // Can't add primary model
    if (multiModelConfig.some(c => c.modelId === modelId)) return // Already added
    if (multiModelConfig.length >= MAX_SECONDARY_MODELS) return // Max 3 secondary models
    
    const remainingSlots = MAX_TOTAL_REQUESTS - (primaryModelRequests + multiModelConfig.reduce((sum, c) => sum + c.requests, 0))
    if (remainingSlots <= 0) return // No remaining request capacity
    
    const newConfig = [...multiModelConfig, { modelId, requests: Math.min(1, remainingSlots) }]
    setMultiModelConfig(newConfig)
  }, [selectedModel, multiModelConfig, primaryModelRequests, setMultiModelConfig])

  // Remove a secondary model
  const removeMultiModel = useCallback((modelId: string) => {
    const newConfig = multiModelConfig.filter(c => c.modelId !== modelId)
    setMultiModelConfig(newConfig)
  }, [multiModelConfig, setMultiModelConfig])

  // Update requests for a specific secondary model
  const updateMultiModelRequests = useCallback((modelId: string, requests: number) => {
    const otherTotal = primaryModelRequests + multiModelConfig
      .filter(c => c.modelId !== modelId)
      .reduce((sum, c) => sum + c.requests, 0)
    const maxAllowed = Math.min(MAX_REQUESTS_PER_MODEL, Math.max(1, MAX_TOTAL_REQUESTS - otherTotal))
    const clamped = Math.min(Math.max(1, requests), maxAllowed)
    
    const newConfig = multiModelConfig.map(c => 
      c.modelId === modelId ? { ...c, requests: clamped } : c
    )
    setMultiModelConfig(newConfig)
  }, [primaryModelRequests, multiModelConfig, setMultiModelConfig])

  return {
    // State
    multiModelEnabled,
    primaryModelRequests,
    multiModelConfig,
    secondaryRequestsTotal,
    
    // Computed
    getTotalRequests,
    
    // Actions
    setMultiModelEnabled,
    setPrimaryModelRequests,
    setMultiModelConfig,
    toggleMultiModel,
    updatePrimaryRequests,
    addMultiModel,
    removeMultiModel,
    updateMultiModelRequests,
    
    // Constants
    MAX_SECONDARY_MODELS,
    MAX_REQUESTS_PER_MODEL,
    MAX_TOTAL_REQUESTS,
  }
}
