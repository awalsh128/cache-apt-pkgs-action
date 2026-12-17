/**
 * Steps the `skip_steps` input can turn off.
 *
 * Each one costs time and only some workflows need it. Adding a name here makes `all` skip it too.
 */
export const SKIPPABLE_STEPS = ["alternatives", "ldconfig"] as const;

/** Name of a step the `skip_steps` input can turn off. */
export type SkippableStep = (typeof SKIPPABLE_STEPS)[number];

/** Input value that skips every step in {@link SKIPPABLE_STEPS}. */
const ALL_STEPS = "all";

function isSkippableStep(name: string): name is SkippableStep {
  return SKIPPABLE_STEPS.some((step) => step === name);
}

/**
 * Parses the `skip_steps` input.
 *
 * @param value Step names separated by commas, spaces or newlines. `all` selects every step.
 * @returns The steps to skip, each listed once. Empty when the input is empty.
 * @throws Error when a name is neither `all` nor a known step.
 */
export function parseSkipSteps(value: string): SkippableStep[] {
  const names = value.split(/[\s,]+/).filter((name) => name.length > 0);
  const unknown = names.filter((name) => name !== ALL_STEPS && !isSkippableStep(name));
  if (unknown.length > 0) {
    throw new Error(
      `skip_steps has unknown names: ${unknown.join(", ")}. ` +
        `Valid names are: ${[ALL_STEPS, ...SKIPPABLE_STEPS].join(", ")}.`,
    );
  }
  return SKIPPABLE_STEPS.filter((step) => names.includes(ALL_STEPS) || names.includes(step));
}
