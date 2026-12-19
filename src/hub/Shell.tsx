// Adapted from satnaing/shadcn-admin @ de00d9aecf83d50a2aba9770fdf25c4811b39281
// MIT, Sat Naing. See /hub-shadcn-admin-LICENSE.txt
import { useEffect, useState } from 'react'

const cn = (...args: (string | false | undefined)[]) => args.filter(Boolean).join(' ')

type HeaderProps = React.HTMLAttributes<HTMLElement> & {
  fixed?: boolean
}

export function Header({ className, fixed, children, ...props }: HeaderProps) {
  const [offset, setOffset] = useState(0)

  useEffect(() => {
    const onScroll = () => {
      setOffset(document.body.scrollTop || document.documentElement.scrollTop)
    }

    // Add scroll listener to the body
    document.addEventListener('scroll', onScroll, { passive: true })

    // Clean up the event listener on unmount
    return () => document.removeEventListener('scroll', onScroll)
  }, [])

  return (
    <header className={cn('topbar', fixed && 'sticky', fixed && offset > 10 && 'shadow', className)} {...props}>
      {children}
    </header>
  )
}

type MainProps = React.HTMLAttributes<HTMLElement> & {
  fixed?: boolean
  fluid?: boolean
}

export function Main({ fixed, className, fluid, ...props }: MainProps) {
  return (
    <main
      data-layout={fixed ? 'fixed' : 'auto'}
      className={cn('main', fixed && 'fixed', !fluid && 'bounded', className)}
      {...props}
    />
  )
}

export function Card({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='card'
      className={cn('card', className)}
      {...props}
    />
  )
}

export function Input({ className, type, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot='input'
      className={cn('input', className)}
      {...props}
    />
  )
}
