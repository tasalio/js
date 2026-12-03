import { usePathname, useSegments } from 'expo-router';
import { useEffect } from 'react';
import { screen } from '@tasalio/react-native';

/** In the root `_layout`: a `$screen` per route, named by its file route such as `/users/[id]` (groups left out). */
export function useTasalioScreens(): void {
  const segments = useSegments() as string[];
  const path = usePathname();
  useEffect(() => screen(`/${segments.filter((s) => !/^\(.*\)$/.test(s)).join('/')}`), [path]);
}
