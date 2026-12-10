import type { ComponentProps } from "react";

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
      onClick={(event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
          return;
        event.preventDefault();
        onOpen(id);
      }}
    />
  );
}
