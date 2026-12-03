declare module '$app/navigation' {
  export function afterNavigate(callback: (navigation: { to: { route: { id: string | null } } | null }) => void): void;
}
