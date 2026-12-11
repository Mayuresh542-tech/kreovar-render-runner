import React from "react";
import { Composition } from "remotion";
import GeneratedScene from "./GeneratedScene";

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="OptionAScene"
      component={GeneratedScene as React.ComponentType<Record<string, unknown>>}
      durationInFrames={90}
      fps={30}
      width={1080}
      height={1920}
      calculateMetadata={({ props }) => {
        const fps = Number(props?.fps || 30);
        const durationInFrames = Math.max(15, Number(props?.durationInFrames || 90));
        const width = Math.max(320, Number(props?.width || 1080));
        const height = Math.max(320, Number(props?.height || 1920));
        return { fps, durationInFrames, width, height };
      }}
      defaultProps={{
        fps: 30,
        durationInFrames: 90,
        width: 1080,
        height: 1920,
      }}
    />
  );
};
