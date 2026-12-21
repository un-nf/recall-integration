// Validate only when a Recall operation runs. The local health check needs no credentials.
const regions = new Set(["us-west-2", "us-east-1", "eu-central-1", "ap-northeast-1"]);

export function getRecallConfig(env = process.env) {
  const region = env.RECALL_REGION?.trim();
  const apiKey = env.RECALL_API_KEY?.trim();
  if (!region || !regions.has(region)) {
    throw new Error("Set RECALL_REGION to the region of your Recall workspace.");
  }
  if (!apiKey || !/^[!-~]+$/.test(apiKey)) {
    throw new Error("Set RECALL_API_KEY to the raw workspace key without the Token prefix.");
  }
  return { region, apiKey };
}