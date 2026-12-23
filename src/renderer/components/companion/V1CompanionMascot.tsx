import React from 'react';
import type { CompanionOverlayMode } from './types';

export interface V1CompanionMascotProps {
  mode: Exclude<CompanionOverlayMode, 'hidden'>;
  dark?: boolean;
  showBuddies?: boolean;
  className?: string;
}

const INK = '#1F1B18';
const TERRA = '#E3876A';
const CHEEK = '#C9503F';
const BUDDY_FILL = '#26221F';
const BUDDY_STROKE_LIGHT = '#0E0C0B';
const BUDDY_STROKE_DARK = '#5B544E';
const CREAM = '#F4E9DD';

interface ArmSpec {
  px: number;
  py: number;
  angle: number;
  len: number;
  front?: boolean;
  animated?: boolean;
}

function renderBlockArm(
  arm: ArmSpec,
  fill: string,
  stroke: string,
  key: string,
): React.ReactNode {
  const width = 15;
  const y0 = arm.front ? -width / 2 + 1 : -9;
  return (
    <g key={key} transform={`translate(${arm.px} ${arm.py}) rotate(${arm.angle})`}>
      <g className={arm.animated ? 'animate-pulse motion-reduce:animate-none' : undefined}>
        <rect
          x={-width / 2}
          y={y0}
          width={width}
          height={arm.len - y0}
          rx={3.5}
          fill={fill}
          stroke={stroke}
          strokeWidth={4}
          strokeLinejoin="round"
        />
      </g>
    </g>
  );
}

function renderEyes(
  mode: Exclude<CompanionOverlayMode, 'hidden'>,
  buddy: boolean,
): React.ReactNode {
  const color = buddy ? CREAM : INK;
  const dx = mode === 'dodging' ? -3.2 : 0;
  const dy = mode === 'dodging' ? -1.4 : 0;
  return [28, 72].map((x) => (
    <g key={x} transform={`translate(${x + dx} ${38 + dy})`}>
      {buddy ? (
        <ellipse rx={5.6} ry={7.6} fill={color} />
      ) : (
        <>
          <ellipse rx={7.6} ry={9.4} fill={color} />
          <circle cx={2.5} cy={-3.5} r={3} fill="#FFFFFF" />
          <circle cx={-2.7} cy={3.3} r={1.35} fill="#FFFFFF" />
        </>
      )}
    </g>
  ));
}

function renderV1Mouth(
  mode: Exclude<CompanionOverlayMode, 'hidden'>,
  buddy: boolean,
): React.ReactNode {
  const stroke = buddy ? CREAM : INK;
  const strokeWidth = buddy ? 2.8 : 3.4;
  // V1 agile smile arc mouth (no separate eye-cover branch per ISS-038 5A).
  const d =
    mode === 'paused'
      ? 'M44 60.5 Q50 63.2 56 60.5'
      : mode === 'dodging'
        ? 'M45.5 61 Q51 63.6 56 60'
        : 'M40.5 57.6 Q50 66.4 59.5 57.6';

  return (
    <path
      d={d}
      fill="none"
      stroke={stroke}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  );
}

function poseArms(mode: Exclude<CompanionOverlayMode, 'hidden'>): ArmSpec[] {
  switch (mode) {
    case 'working':
      return [
        { px: 4, py: 72, angle: -38, len: 36, front: true, animated: true },
        { px: 96, py: 72, angle: 38, len: 36, front: true, animated: true },
      ];
    case 'dodging':
      return [
        { px: 3, py: 70, angle: 24, len: 24 },
        { px: 97, py: 70, angle: -24, len: 24 },
      ];
    case 'paused':
      // Unified hands-off pause posture (never covers eyes; clear pause stance).
      return [
        { px: 2, py: 54, angle: 118, len: 28 },
        { px: 98, py: 54, angle: -118, len: 28 },
      ];
    case 'idle':
      return [
        { px: 3, py: 76, angle: -3, len: 17, front: true },
        { px: 97, py: 76, angle: 3, len: 17, front: true },
      ];
  }
}

/**
 * Authoritative V1 ("灵动微笑弧嘴 × 方块儿胳膊") single-protagonist desktop
 * companion SVG illustration. Pure front-facing flat terracotta cube, zero
 * 3D side folds, zero top protrusions, straight-edged blocky arms.
 */
export const V1CompanionMascot: React.FC<V1CompanionMascotProps> = ({
  mode,
  dark = false,
  showBuddies = false,
  className,
}) => {
  const deskStroke = dark ? '#D8D0C7' : INK;
  const kbFill = dark ? '#2E2A27' : '#FFFFFF';
  const buddyStroke = dark ? BUDDY_STROKE_DARK : BUDDY_STROKE_LIGHT;
  const arms = poseArms(mode);
  const backArms = arms.filter((a) => !a.front);
  const frontArms = arms.filter((a) => a.front);

  return (
    <svg
      viewBox="0 0 260 176"
      role="img"
      aria-label={`AgenTeam V1 companion (${mode})`}
      data-v1-mascot-mode={mode}
      className={className}
    >
      {/* Desk baseline */}
      <line
        x1={22}
        y1={132}
        x2={238}
        y2={132}
        stroke={deskStroke}
        strokeWidth={2.6}
        strokeLinecap="round"
      />

      {/* Optional charcoal partner cubes (for hero/team showcase contexts) */}
      {showBuddies && (
        <>
          <g transform="translate(24 72) scale(0.54)">
            <rect
              x={0}
              y={0}
              width={100}
              height={90}
              rx={18}
              fill={BUDDY_FILL}
              stroke={buddyStroke}
              strokeWidth={4.5}
            />
            {renderEyes('idle', true)}
            {renderV1Mouth('idle', true)}
          </g>
          <g transform="translate(182 72) scale(0.54)">
            <rect
              x={0}
              y={0}
              width={100}
              height={90}
              rx={18}
              fill={BUDDY_FILL}
              stroke={buddyStroke}
              strokeWidth={4.5}
            />
            {renderEyes('idle', true)}
            {renderV1Mouth('idle', true)}
          </g>
        </>
      )}

      {/* Subtle mode cue */}
      {mode === 'dodging' && (
        <g stroke={TERRA} strokeWidth={2.4} strokeLinecap="round" opacity={0.85}>
          <line x1={194} y1={52} x2={212} y2={52} />
          <line x1={198} y1={64} x2={218} y2={64} />
          <line x1={194} y1={76} x2={208} y2={76} />
        </g>
      )}

      {mode === 'paused' && (
        <g transform="translate(130 16)" data-v1-pause-indicator>
          <rect
            x={-16}
            y={-10}
            width={32}
            height={22}
            rx={8}
            fill={kbFill}
            stroke={deskStroke}
            strokeWidth={2.2}
          />
          <rect x={-6.5} y={-4} width={4.2} height={10} rx={1.4} fill={deskStroke} />
          <rect x={2.3} y={-4} width={4.2} height={10} rx={1.4} fill={deskStroke} />
        </g>
      )}

      {/* V1 Protagonist: pure front-facing smooth terracotta cube, zero top protrusions */}
      <g transform={`translate(${mode === 'dodging' ? 72 : 80} 40)`}>
        {backArms.map((a, i) => renderBlockArm(a, TERRA, INK, `back-${i}`))}
        <rect
          x={0}
          y={0}
          width={100}
          height={90}
          rx={18}
          fill={TERRA}
          stroke={INK}
          strokeWidth={4.5}
        />
        <ellipse cx={14.5} cy={52} rx={6.2} ry={3.4} fill={CHEEK} opacity={0.26} />
        <ellipse cx={85.5} cy={52} rx={6.2} ry={3.4} fill={CHEEK} opacity={0.26} />
        {renderEyes(mode, false)}
        {renderV1Mouth(mode, false)}
        {frontArms.map((a, i) => renderBlockArm(a, TERRA, INK, `front-${i}`))}
      </g>

      {/* Compact single-protagonist workstation keyboard + mouse (1B) */}
      <g>
        <rect
          x={95}
          y={141}
          width={70}
          height={16}
          rx={3}
          fill={kbFill}
          stroke={deskStroke}
          strokeWidth={2.2}
        />
        {[0, 1].map((row) =>
          [0, 1, 2, 3, 4, 5, 6, 7].map((col) => (
            <rect
              key={`${row}-${col}`}
              x={99.5 + col * 7.9}
              y={144 + row * 5.2}
              width={5.6}
              height={3.2}
              rx={0.8}
              fill="none"
              stroke={deskStroke}
              strokeWidth={1.1}
            />
          )),
        )}
        <rect
          x={179}
          y={139}
          width={18}
          height={22}
          rx={9}
          fill={kbFill}
          stroke={deskStroke}
          strokeWidth={2.2}
        />
        <line x1={188} y1={139} x2={188} y2={147} stroke={deskStroke} strokeWidth={1.6} />
      </g>
    </svg>
  );
};
