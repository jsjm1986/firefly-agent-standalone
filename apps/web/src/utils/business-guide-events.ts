export const PROFILE_FACTS_CHANGED = 'firefly-profile-facts-changed';
export const BUSINESS_GUIDE_CHANGED = 'firefly-business-guide-changed';

export function refreshBusinessGuide(): void {
  window.dispatchEvent(new Event(BUSINESS_GUIDE_CHANGED));
}
