import { useEffect, useRef, useState, type CSSProperties } from "react";
import styles from "./wireframe.module.css";

export function InlineEditor({
  value,
  multiline = false,
  kind,
  style,
  onFinish,
}: {
  value: string;
  multiline?: boolean;
  kind: string;
  style?: CSSProperties;
  onFinish: (value: string | null) => void;
}) {
  const [text, setText] = useState(value);
  const input = useRef<HTMLTextAreaElement>(null);
  const finished = useRef(false);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  function finish(next: string | null) {
    if (finished.current) return;
    finished.current = true;
    onFinish(next);
  }
  return (
    <textarea
      ref={input}
      data-inline-editor
      data-kind={kind}
      aria-label="Edit element text"
      className={styles.inlineEditor}
      style={style}
      rows={1}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
      }}
      onPointerDown={(e) => {
        e.stopPropagation();
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
      }}
      onBlur={() => {
        finish(text);
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") {
          e.preventDefault();
          finish(null);
        }
        if (
          e.key === "Enter" &&
          !e.nativeEvent.isComposing &&
          (!multiline || e.metaKey || e.ctrlKey)
        ) {
          e.preventDefault();
          finish(text);
        }
      }}
    />
  );
}
