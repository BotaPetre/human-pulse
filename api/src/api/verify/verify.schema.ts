/** Builds the outer body schema with the deployment's unpacked answer cap in one place. */
export function createVerifyBodySchema(answerMaxBytes: number) {
  return {
    type: 'object',
    required: ['examGUID', 'proof', 'answer'],
    additionalProperties: false,
    properties: {
      examGUID: { type: 'string', format: 'uuid', maxLength: 36 },
      proof: {
        type: 'object',
        required: ['certificateChain', 'signature'],
        additionalProperties: false,
        properties: {
          certificateChain: {
            type: 'array',
            minItems: 2,
            maxItems: 10,
            items: { type: 'string', minLength: 1, maxLength: 8192 },
          },
          signature: { type: 'string', minLength: 1, maxLength: 512 },
        },
      },
      answer: { type: 'string', minLength: 2, maxLength: answerMaxBytes },
    },
  } as const;
}
