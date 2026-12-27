import React from 'react'
import Sentences from '../shared/Sentences.tsx'
import { useApp } from '../../AppContext.tsx'

type ErrorBoundaryProps = {
  children: React.ReactNode
}

type ErrorBoundaryState = {
  error: unknown
}

function formatError(error: unknown) {
  if (error instanceof Error) {
    return error.stack || error.message
  }
  return String(error)
}

function CrashNotice({ detail }: { detail: string }) {
  const { t } = useApp() as { t: (key: string) => string }
  return (
    <div className="p-4">
      <div role="alert" className="ui-error"><Sentences text={t('receipt_settings_crashed')} /></div>
      <pre className="mt-3 overflow-auto rounded bg-gray-100 p-2 text-xs text-gray-900 dark:bg-gray-800 dark:text-gray-100">{detail}</pre>
    </div>
  )
}

export default class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[ReceiptSettings][ErrorBoundary] caught error', error, info)
  }

  render() {
    if (this.state.error) {
      return <CrashNotice detail={formatError(this.state.error)} />
    }
    return this.props.children
  }
}
