function errorMessage(payload, fallback) {
  if (typeof payload?.error === "string" && payload.error) return payload.error;
  if (typeof payload?.error?.message === "string" && payload.error.message) {
    return payload.error.message;
  }
  if (typeof payload?.message === "string" && payload.message) return payload.message;
  return fallback;
}

function createResponseError(status, payload, fallback) {
  const code = payload?.code ?? payload?.error?.code;
  const details = payload?.data;
  return Object.assign(new Error(errorMessage(payload, fallback)), {
    ...(code ? { code } : {}),
    status,
    statusCode: status,
    ...(details !== undefined ? { details } : {}),
  });
}

async function readResponseError(response, fallback) {
  const payload = await response.json().catch(() => null);
  return createResponseError(response.status, payload, fallback);
}

function toFailure(error) {
  return {
    success: false,
    error: error?.message || String(error),
    // A DOMException's legacy numeric code (a fetch timeout's is 23) is not an
    // error code; renderers match codes as strings.
    ...(typeof error?.code === "string" && error.code ? { code: error.code } : {}),
    ...(Number.isInteger(error?.status) ? { status: error.status } : {}),
    ...(error?.details !== undefined ? { details: error.details } : {}),
  };
}

module.exports = { createResponseError, readResponseError, toFailure };
