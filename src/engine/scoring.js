export function computeScore(analyst, validator) {
  if (!analyst) {
    return { final: 0, grade: 'F', passed: false, reason: 'No analyst result' };
  }

  if (analyst.no_trade) {
    return { final: 0, grade: null, passed: false, reason: analyst.reason || 'Analyst returned no trade' };
  }

  const analystConf = Number(analyst.confidence) || 0;
  const validatorConf = validator ? (Number(validator.confidence) || analystConf) : analystConf;

  const weighted = Math.round(analystConf * 0.4 + validatorConf * 0.6);

  const grade = validator?.grade || analyst?.grade || 'C';
  const gradePass = ['A', 'B'].includes(grade);
  const minConf = grade === 'A' ? 90 : 80;
  const validatorPass = validator ? validator.approved !== false && validator.no_trade !== true : true;
  const confPass = weighted >= minConf;

  const warnings = [];
  if (!confPass) warnings.push(`Confidence below threshold (${weighted}%)`);
  if (!gradePass) warnings.push(`Low grade (${grade})`);
  if (!validatorPass) warnings.push('Validator rejected signal');

  const passed = gradePass && confPass && validatorPass;

  return {
    final: weighted,
    grade,
    passed,
    reason: passed ? 'All checks passed' : warnings.join('; '),
    warnings,
  };
}

export function filterNoise(score, history = []) {
  if (!score.passed) return { passed: false, reason: 'Score check failed' };

  const recent = history.filter((h) => h.result === 'Loss').slice(-3);
  if (recent.length >= 3) {
    return { passed: false, reason: 'Noise filter: 3 consecutive losses on recent signals' };
  }

  return { passed: true, reason: 'Noise check passed' };
}
