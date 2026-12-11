import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";

export const GeneratedScene: React.FC<{ title?: string; subtitle?: string; accent?: string }> = ({
  title = "KREOVAR",
  subtitle = "MOTION",
  accent = "#38bdf8",
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({ frame, fps, config: { damping: 16, stiffness: 120 } });
  const opacity = interpolate(frame, [0, 10], [0, 1], { extrapolateRight: "clamp" });

  return (
    <AbsoluteFill style={{ justifyContent: "center", alignItems: "center", opacity }}>
      <div
        style={{
          padding: "28px 44px",
          borderRadius: 24,
          background: "rgba(10, 14, 24, 0.88)",
          border: `2px solid ${accent}`,
          transform: `scale(${0.85 + 0.15 * enter})`,
          color: "#fff",
          fontFamily: "Inter, system-ui, sans-serif",
          textAlign: "center",
        }}
      >
        <div style={{ fontSize: 18, fontWeight: 700, letterSpacing: 3, color: accent }}>
          {subtitle}
        </div>
        <div style={{ fontSize: 54, fontWeight: 900, marginTop: 8 }}>{title}</div>
      </div>
    </AbsoluteFill>
  );
};

export default GeneratedScene;
