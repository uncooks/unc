export interface TaskNavigation {
  id: number;
  href: string;
}

/** Exact identity fences delayed commits, including A → B → A navigation. */
export function sameTaskNavigation(
  pending: TaskNavigation | null,
  completed: TaskNavigation,
): boolean {
  return pending?.id === completed.id && pending.href === completed.href;
}
