import { z } from 'zod/v4';

const v2UuidPattern = '^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000)$';

/** Preserve the v2 advertised schema while the runtime retains its own validation. */
export function toV2WireInputSchema(schema: z.ZodType) {
  return z.toJSONSchema(schema, {
    target: 'draft-7', io: 'input',
    override: ({ zodSchema, jsonSchema }) => {
      if (zodSchema instanceof z.ZodDiscriminatedUnion && jsonSchema.oneOf) {
        // The discriminator makes the branches disjoint under either keyword.
        jsonSchema.anyOf = jsonSchema.oneOf;
        delete jsonSchema.oneOf;
      }
      if (jsonSchema.format === 'uuid') jsonSchema.pattern = v2UuidPattern;
    },
  });
}
