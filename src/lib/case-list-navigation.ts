// Preserve the exact list entry only for same-tab navigation from All Cases.
// Direct links, new tabs and browsers without navigation history use /cases.
export function returnToCaseList(event: { preventDefault: () => void }) {
  const navigation = (
    window as Window & {
      navigation?: {
        currentEntry: NavigationHistoryEntry | null;
        entries(): NavigationHistoryEntry[];
      };
    }
  ).navigation;
  const index = navigation?.currentEntry?.index;
  if (!navigation || index == null || index < 1) return;
  const previous = navigation.entries()[index - 1];
  if (
    !previous?.sameDocument ||
    previous.url !== window.location.origin + "/cases"
  )
    return;
  event.preventDefault();
  window.history.back();
}
