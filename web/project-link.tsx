import type { ComponentProps, MouseEvent } from "react";

export function followLink(
  event: MouseEvent<HTMLAnchorElement>,
  visit: () => void,
) {
  if (
    event.button ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.shiftKey
  )
    return;
  event.preventDefault();
  visit();
}

export function ProjectLink({
  id,
  onOpen,
  ...link
}: Pick<ComponentProps<"a">, "children" | "className" | "ref"> & {
  id: string;
  onOpen: (id: string) => void;
}) {
  return (
    <a
      {...link}
      href={"?project=" + encodeURIComponent(id)}
      onClick={(event) => followLink(event, () => onOpen(id))}
    />
  );
}
