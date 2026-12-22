/**
 * 内联下拉箭头图标（替代原 10 张配置卡片中唯一的 DSH 依赖 `IconChevronDownOutlineMedium`）。
 */
import type { SVGProps } from 'react'

export interface ChevronDownIconProps extends SVGProps<SVGSVGElement> {
  size?: number
}

export function ChevronDownIcon({ size = 16, ...rest }: ChevronDownIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      {...rest}
    >
      <path
        d="M4 6l4 4 4-4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
