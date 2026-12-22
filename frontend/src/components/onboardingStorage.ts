const WIZARD_KEY = 'ocp_onboarding_complete';

export function isOnboardingComplete() {
  return localStorage.getItem(WIZARD_KEY) === 'true';
}

export function markOnboardingComplete() {
  localStorage.setItem(WIZARD_KEY, 'true');
}

export function resetOnboarding() {
  localStorage.removeItem(WIZARD_KEY);
}
