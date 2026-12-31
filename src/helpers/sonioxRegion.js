// A Soniox key works in one region and does not say which. US is assumed; a key it refuses is asked about at all four
// (a free request), and the answer is remembered while the app runs. Only US has been tested with a real key.
const REGIONS = { us: "", eu: "eu.", jp: "jp.", in: "in." };
const known = new Map();

const regionOf = (apiKey) => known.get(apiKey) ?? "us";
const apiUrl = (region) => `https://api.${REGIONS[region]}soniox.com/v1`;

// The region that accepts the key, or null when none does or none answers.
async function findRegion(apiKey, fetchImpl = fetch) {
  const asked = Object.keys(REGIONS).map(async (region) => {
    const res = await fetchImpl(`${apiUrl(region)}/files?limit=1`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`refused (${res.status})`);
    return region;
  });
  const region = await Promise.any(asked).catch(() => null);
  if (region) known.set(apiKey, region);
  return region;
}

module.exports = { REGIONS: Object.keys(REGIONS), regionOf, apiUrl, findRegion };
