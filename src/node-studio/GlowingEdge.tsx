/**
 * Custom glowing bezier edge with animated flowing data particle (`src/node-studio/GlowingEdge.tsx`).
 */
import React from 'react';
import { BaseEdge, getBezierPath, type EdgeProps } from '@xyflow/react';
import { PORT_COLORS, type PortType } from './catalog';

export interface GlowingEdgeData extends Record<string, unknown> {
  portType?: PortType;
  active?: boolean;
  running?: boolean;
  cached?: boolean;
}

export const GlowingEdge: React.FC<EdgeProps> = ({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  selected,
  data,
}) => {
  const edgeData = (data ?? {}) as GlowingEdgeData;
  const portHex = edgeData.portType ? PORT_COLORS[edgeData.portType]?.hex : '#71717A';
  const strokeColor = edgeData.running
    ? '#FF7A18'
    : edgeData.active
    ? portHex
    : edgeData.cached
    ? '#2DD4BF'
    : selected
    ? '#FFFFFF'
    : `${portHex}88`;

  const [edgePath] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });

  const showFlow = Boolean(edgeData.running || edgeData.active);

  return (
    <g>
      {/* Soft ambient glow underneath active/selected edges */}
      {(showFlow || selected) && (
        <path
          d={edgePath}
          fill="none"
          stroke={strokeColor}
          strokeWidth={selected ? 7 : 6}
          strokeOpacity={0.22}
          style={{ filter: 'blur(3px)' }}
        />
      )}

      <BaseEdge
        id={id}
        path={edgePath}
        style={{
          stroke: strokeColor,
          strokeWidth: selected ? 2.8 : showFlow ? 2.4 : 1.8,
          strokeDasharray: edgeData.running ? '8 5' : undefined,
        }}
      />

      {/* Animated flowing energy dot along the bezier curve */}
      {showFlow && (
        <circle
          r={edgeData.running ? 4 : 3}
          fill={edgeData.running ? '#FF3D81' : strokeColor}
          style={{ filter: `drop-shadow(0 0 6px ${edgeData.running ? '#FF7A18' : strokeColor})` }}
        >
          <animateMotion
            dur={edgeData.running ? '1.1s' : '2.4s'}
            repeatCount="indefinite"
            path={edgePath}
          />
        </circle>
      )}
    </g>
  );
};
