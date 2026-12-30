'use strict';

/**
 * Running the product extractor over one stored document.
 *
 * The request and the parsing come from the vendored copy of
 * src/extraction/productExtractor.js (see scripts/vendor-extraction.mjs), so
 * the server asks exactly what the review screen expects to read back. This
 * module adds only what a server needs: the API key, the HTTP call, and a
 * transport seam for tests.
 *
 * Non-streaming: max_tokens is 16,000, inside what a non-streaming request can
 * return before the SDK's timeout, and the caller needs the whole message
 * anyway. No refusal fallback, for the same reason as the eval: an answer from
 * another model must not be stored as this extractor's.
 */

const config = require('../config');

let extractorModule = null;
async function extractor() {
  extractorModule ??= await import('./vendor/productExtractor.mjs');
  return extractorModule;
}

let SdkModule = null;
function Anthropic() {
  SdkModule ??= require('@anthropic-ai/sdk');
  return SdkModule.default || SdkModule;
}

// The test seam. Real requests use global fetch; tests substitute a fake
// transport here, because the test suite itself talks to the app through
// global fetch and must not be intercepted.
let transport = null;

const isConfigured = () => Boolean(config.extraction.apiKey);

class ExtractionError extends Error {
  constructor(code, status, message) {
    super(message || code);
    this.code = code;
    this.status = status;
  }
}

/**
 * @param {Object} document  contract C1, pages included
 * @returns {Promise<{record:Object, model:string, promptSha:string, usage:Object|null}>}
 */
async function runExtraction(document) {
  if (!isConfigured()) throw new ExtractionError('extraction_not_configured', 503);
  const x = await extractor();
  const params = x.buildRequest({ document });

  const Sdk = Anthropic();
  const client = new Sdk({
    apiKey: config.extraction.apiKey,
    maxRetries: 2,
    timeout: 10 * 60 * 1000,
    ...(transport ? { fetch: transport } : {}),
  });

  let message;
  try {
    message = await client.messages.create(params);
  } catch (err) {
    // Typed, most specific first. None of these is stored as a run: there is
    // no model response to store, and a stored "failure" would read as an
    // extraction that found nothing.
    if (err instanceof Sdk.AuthenticationError || err instanceof Sdk.PermissionDeniedError) {
      throw new ExtractionError('extraction_misconfigured', 503, 'the extraction API key was rejected');
    }
    if (err instanceof Sdk.RateLimitError) throw new ExtractionError('extraction_rate_limited', 503);
    if (err instanceof Sdk.BadRequestError) throw new ExtractionError('extraction_rejected', 502, err.message);
    if (err instanceof Sdk.APIError) throw new ExtractionError('extraction_upstream_failed', 502, err.message);
    throw err;
  }

  return {
    record: x.recordResponse(message),
    model: x.MODEL,
    promptSha: await x.productPromptSha(),
    usage: message.usage ? {
      input_tokens: message.usage.input_tokens ?? null,
      output_tokens: message.usage.output_tokens ?? null,
      cache_creation_input_tokens: message.usage.cache_creation_input_tokens ?? null,
      cache_read_input_tokens: message.usage.cache_read_input_tokens ?? null,
    } : null,
  };
}

/** Predictions (contract C2) from a stored record, against the document's text. */
async function predictionsFor(record, document) {
  const x = await extractor();
  return x.parseRecord(record, document);
}

async function productFields() {
  const schema = await import('./vendor/schema.mjs');
  return schema.PRODUCT_FIELDS;
}

async function validValue(field, value) {
  const x = await extractor();
  return x.validValue(field, value);
}

module.exports = {
  runExtraction,
  predictionsFor,
  productFields,
  validValue,
  isConfigured,
  ExtractionError,
  _testing: {
    setTransport(fn) { transport = fn; },
    reset() { transport = null; },
  },
};
