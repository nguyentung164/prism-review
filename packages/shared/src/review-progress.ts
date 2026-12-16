import type { AngularUnit } from './types.js';

export function isReviewableUnit(unit: AngularUnit): boolean {
  return unit.riskTier !== 'noise' && unit.files.some((file) => !file.isNoise);
}

export function requiresManualReview(unit: AngularUnit): boolean {
  return (unit.riskTier === 'critical' || unit.riskTier === 'high') && isReviewableUnit(unit);
}
