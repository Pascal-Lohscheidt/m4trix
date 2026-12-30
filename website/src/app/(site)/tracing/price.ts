export type Agent = 'm4trix' | 'langGraph';

/** One run of 10 model calls and 9 tool calls, counted with the real S3, DynamoDB and folder adapters. */
const RUN = {
  m4trix: { writes: 0.000266, storedKb: 138, diskKb: 152 },
  langGraph: { writes: 0.000652, storedKb: 377, diskKb: 437 },
};
/** Dollars for a GB in S3 for a month, us-east-1, December 2026. */
const S3_GB = 0.023;

/** What the runs of one month cost at AWS, or need on a disk. */
export function monthlyBill(agent: Agent, runs: number): { aws: string; disk: string } {
  const { writes, storedKb, diskKb } = RUN[agent];
  const dollars = runs * (writes + (storedKb / 1e6) * S3_GB);
  const gb = (runs * diskKb) / 1e6;
  return {
    aws: `$${dollars < 10 ? dollars.toFixed(2) : short(dollars)}`,
    disk: gb < 1 ? `${Math.round(gb * 1000)} MB` : `${short(gb)} GB`,
  };
}

function short(value: number): string {
  if (value >= 100) return Math.round(value).toLocaleString('en');
  return value.toFixed(value >= 10 ? 0 : 1);
}
