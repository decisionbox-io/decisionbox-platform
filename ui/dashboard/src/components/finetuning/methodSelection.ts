import type { BaseModel, JobMethod } from '@/lib/finetuning-api';

// Pure helpers behind the wizard's Method dropdown filtering. Kept
// in a standalone module so the Jest tests can assert the logic
// without driving the Mantine Select widget through jsdom (which
// is slow and brittle).

// resolveSupportedMethods returns the set of JobMethod values the
// currently-selected base model declares it can be trained with.
// Defaults to ['supervised'] when no model is selected (or its
// `methods` array is empty / missing) so the dropdown never
// renders empty — every supported provider supports supervised
// today, and a fresh wizard render shouldn't show an empty Method
// dropdown while the base-models list loads.
export function resolveSupportedMethods(baseModel: BaseModel | undefined): JobMethod[] {
  if (baseModel && Array.isArray(baseModel.methods) && baseModel.methods.length > 0) {
    return baseModel.methods;
  }
  return ['supervised'];
}

// snapMethod returns the method that should be active after the
// base model changes: keep the user's selection when it's still
// supported, otherwise snap to the first supported method. Centralised
// so the wizard's "method changes when base model changes" useEffect
// doesn't sprinkle this branch across the render path.
export function snapMethod(current: JobMethod, supported: JobMethod[]): JobMethod {
  if (supported.includes(current)) return current;
  // supported is guaranteed non-empty by resolveSupportedMethods.
  return supported[0];
}
