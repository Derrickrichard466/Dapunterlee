export function combineConfidence(analystConfidence, validatorConfidence, validatorApproved) {
  if (!validatorApproved) return null;
  const combined = Math.round(analystConfidence * 0.6 + validatorConfidence * 0.4);
  return Math.max(0, Math.min(100, combined));
}

export function qualify(combinedConfidence, grade) {
  const gradeOk = ['A', 'B'].includes(grade);
  const minConf = grade === 'A' ? 90 : 80;
  const confOk = combinedConfidence !== null && combinedConfidence >= minConf;
  return {
    grade,
    confidence: combinedConfidence,
    pass: gradeOk && confOk,
  };
}