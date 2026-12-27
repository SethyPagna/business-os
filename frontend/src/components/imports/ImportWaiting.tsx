import { useRef, useState } from 'react'
import { approveImportJob, getImportJobStockPlan } from '../../api/importJobsTransport'
import { beginSingleAction, finishSingleAction } from '../../utils/actionGuards'
import Modal from '../shared/Modal'
import Sentences from '../shared/Sentences.tsx'
import ImportStockPlan, { useImportPlan } from './ImportStockPlan.tsx'
import { fillCount, importApprovalAnswers, importApprovalErrorText,importPlanNeedsALook, importPlanNeedsAYes, importQuantityText, importUnusedCount, readImportPlan } from './importPlan.ts'

type TranslateFn = (key: string) => string | undefined

/** Whether a file that applies by itself has to wait for a yes. Fails when the step cannot be read: nobody knows then. */
export async function importJobNeedsAYes(jobId: string): Promise<boolean> {
  const answer = await getImportJobStockPlan(jobId) as { plan?: unknown } | null
  const plan = readImportPlan(answer)
  if (plan) return importPlanNeedsAYes(plan)
  // Read before an update of the app: the approval makes the server read the file again, and that reading is looked at anew.
  if (answer?.plan === null) return false
  throw new Error('The step before applying could not be read')
}

/**
 * A job in the import tracker that waits for a yes: its row says why ("5 product(s) go to 0"), and Look opens what it would
 * change, with the one button that applies it.
 */
export default function ImportWaiting({ jobId, revision, stockActions, open, onOpen, onClose, onApproved, t }: {
  jobId: string
  /** Changes when the job was read again. */
  revision: string
  stockActions: boolean
  open: boolean
  onOpen: () => void
  onClose: () => void
  onApproved: () => void
  t: TranslateFn
}) {
  const tr = (key: string, fallback: string): string => {
    const value = t(key)
    return value && value !== key ? value : fallback
  }
  const [again, setAgain] = useState(0)
  const { plan, error } = useImportPlan(jobId, true, `${revision}:${again}`)
  const [zeroConfirmed, setZeroConfirmed] = useState('')
  const [approving, setApproving] = useState(false)
  const [refusal, setRefusal] = useState('')
  const approvingRef = useRef(false)
  const zeroOpen = Boolean(plan?.zero.count && zeroConfirmed !== plan.zero.key)

  const approve = async (writeAgain = false) => {
    if (!beginSingleAction(approvingRef)) return
    setApproving(true)
    setRefusal('')
    try {
      await approveImportJob(jobId, { source: 'import_tracker', ...(stockActions ? { confirmStockActions: true } : {}), ...importApprovalAnswers(plan, zeroConfirmed), writeAgain })
      onApproved()
    } catch (failure) {
      setRefusal(importApprovalErrorText(failure, tr))
      setAgain((current) => current + 1)
    } finally {
      finishSingleAction(approvingRef)
      setApproving(false)
    }
  }

  const reasons = plan ? [
    plan.sameFile ? tr('import_plan_same_file_short', 'This file was imported before') : '',
    plan.known?.count ? fillCount(tr('import_plan_known', '{count} row(s) are already written and are left out'), { count: importQuantityText(plan.known.count) }) : '',
    plan.zero.count ? fillCount(tr('import_plan_zero', '{count} product(s) go to 0'), { count: importQuantityText(plan.zero.count) }) : '',
    plan.refused?.count ? fillCount(tr('import_plan_refused', '{count} row(s) will be left out'), { count: importQuantityText(plan.refused.count) }) : '',
    plan.unused?.length ? fillCount(tr('import_plan_unused', '{count} value(s) in the file are not used'), { count: importQuantityText(importUnusedCount(plan.unused)) }) : '',
    plan.fraction?.count ? fillCount(tr('import_plan_fraction', '{count} count(s) are not whole. Is it right?'), { count: importQuantityText(plan.fraction.count) }) : '',
  ].filter(Boolean) : []
  return <>
    {importPlanNeedsALook(plan) ? (
      <div className="mt-1 text-xs font-medium text-amber-700 dark:text-amber-300">
        {reasons.length ? `${reasons.join(' · ')}. ` : ''}
        <button type="button" className="underline" onClick={onOpen}>{tr('import_plan_look', 'Look and confirm')}</button>
      </div>
    ) : null}
    {open ? (
      <Modal title={tr('import_review_title', 'Review before importing')} onClose={onClose} size="lg" unsavedChanges="read-only">
        <div className="space-y-4">
          {plan ? <ImportStockPlan plan={plan} t={t} disabled={approving} onWriteAgain={() => void approve(true)} zeroConfirmed={!zeroOpen} onZeroConfirmed={(yes) => setZeroConfirmed(yes ? plan.zero.key : '')} /> : null}
          {refusal || error ? <p role="alert" className="ui-error-field"><Sentences text={refusal || error} /></p> : null}
          <div className="flex flex-wrap justify-end gap-2 border-t border-slate-100 pt-3 dark:border-slate-800">
            <button type="button" className="btn-secondary" disabled={approving} onClick={onClose}>{tr('close', 'Close')}</button>
            <button type="button" className="btn-primary" disabled={approving || zeroOpen || !plan} onClick={() => void approve()}>{approving ? tr('approving', 'Approving...') : tr('confirm_import', 'Confirm & import')}</button>
          </div>
        </div>
      </Modal>
    ) : null}
  </>
}
