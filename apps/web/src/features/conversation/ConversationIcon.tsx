import type { SVGProps } from "react";

type IconName = "camera" | "send" | "close" | "expand" | "question" | "plus" | "minus" | "down";
const paths: Record<IconName, string> = {
  camera: "M4 6h3l2-3h6l2 3h3v14H4z M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
  send: "M12 19V5 M5 12l7-7 7 7",
  close: "m6 6 12 12 M18 6 6 18",
  expand: "M9 4H4v5 M15 4h5v5 M20 15v5h-5 M9 20H4v-5",
  question: "M9 9a3 3 0 1 1 5 2.2c-1.4.7-2 1.3-2 2.8 M12 17h.01 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0",
  plus: "M12 5v14 M5 12h14",
  minus: "M5 12h14",
  down: "M12 5v14 m-7-7 7 7 7-7",
};

export function ConversationIcon({ name, ...props }: SVGProps<SVGSVGElement> & { name: IconName }) {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}><path d={paths[name]} /></svg>;
}
