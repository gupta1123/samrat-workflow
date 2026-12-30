"use client";

import { useSyncExternalStore } from "react";

function subscribe(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

const isVisible = () => document.visibilityState !== "hidden";
const serverSnapshot = () => true;

export function usePageVisible() {
  return useSyncExternalStore(subscribe, isVisible, serverSnapshot);
}
