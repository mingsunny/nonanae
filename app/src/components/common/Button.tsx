import type { ComponentProps } from 'react'
import styles from './Button.module.css'

// ComponentProps<'button'>는 ref까지 포함한다 (React 19는 ref를 일반 prop으로 넘김)
interface Props extends ComponentProps<'button'> {
  variant?: 'primary' | 'outline'
}

export default function Button({ variant = 'primary', className, ...rest }: Props) {
  const classes = [styles.button, styles[variant], className].filter(Boolean).join(' ')
  return <button type="button" className={classes} {...rest} />
}
