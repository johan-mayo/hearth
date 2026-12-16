import { GROUP_ICONS, groupIcon, type GroupIconProps } from "./groups.tsx";

/**
 * The drawing for a spending category, looked up by its name in any capitals; one with no drawing of its own has that of
 * "Other". It says nothing aloud, since the name is always written beside it. Its colour is the second ink, or that of
 * the slice it stands for, given as `color`.
 */
export function GroupIcon({ name, ...props }: Omit<GroupIconProps, "name"> & { name: string | null | undefined }) {
  // The lookup is a plain object, which answers to a few names of its own: a category called "constructor" finds no drawing in it.
  const Icon = groupIcon(name) ?? GROUP_ICONS.other;
  return <Icon size={20} {...props} />;
}

/** The category to draw for a bill or subscription. A subscription with none is still a subscription. */
export const groupOf = (category: string | null | undefined, kind: "bill" | "subscription") => category ?? (kind === "subscription" ? "Subscriptions" : null);
