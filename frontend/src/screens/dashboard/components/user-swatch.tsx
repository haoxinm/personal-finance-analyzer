import { userChartColor } from "@/components/primitives/user-colors";

/** A small round colour key for a user's series, in the user's own colour. */
export function UserSwatch({ userId, className }: { userId: number; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={className ?? "inline-block h-2.5 w-2.5 shrink-0 rounded-full"}
      style={{ background: userChartColor(userId) }}
    />
  );
}
