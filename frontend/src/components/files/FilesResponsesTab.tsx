import Brain from 'lucide-react/dist/esm/icons/brain.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import ChevronUp from 'lucide-react/dist/esm/icons/chevron-up.js'
import ImageIcon from 'lucide-react/dist/esm/icons/image.js'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import Sparkles from 'lucide-react/dist/esm/icons/sparkles.js'

type TranslateFunction = (key: string, fallback: string, fallbackKm?: string) => string

type AiCitation = {
  title?: string | null
  source?: string | null
  url?: string | null
  note?: string | null
}

type AiRecommendation = {
  product_id?: string | number | null
  image_path?: string | null
  name?: string | null
  brand?: string | null
  category?: string | null
  reason?: string | null
  fit_summary?: string | null
  how_to_use?: string | null
  cautions?: string | null
  citations?: AiCitation[] | null
}

type CandidateProduct = {
  id: string | number
  name?: string | null
  brand?: string | null
  category?: string | null
}

type AiResponseEntry = {
  id: string | number
  provider_name?: string | null
  provider?: string | null
  model?: string | null
  surface?: string | null
  question_text?: string | null
  answer_text?: string | null
  actor_label?: string | null
  actor_user_name?: string | null
  created_at?: string | number | Date | null
  profile?: Record<string, unknown> | null
  candidate_products?: CandidateProduct[] | null
  recommendations?: AiRecommendation[] | null
}

type FilesResponsesTabProps = {
  tr: TranslateFunction
  loadResponses: () => void
  loadingResponses: boolean
  responses: AiResponseEntry[]
  limit: number
  expandedResponseId: AiResponseEntry['id'] | null
  setExpandedResponseId: (updater: (current: AiResponseEntry['id'] | null) => AiResponseEntry['id'] | null) => void
  formatDateTime: (value: AiResponseEntry['created_at']) => string
}

export default function FilesResponsesTab({
  tr,
  loadResponses,
  loadingResponses,
  responses,
  limit,
  expandedResponseId,
  setExpandedResponseId,
  formatDateTime,
}: FilesResponsesTabProps) {
  return (
    <section className="card p-4 sm:p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold text-slate-900 dark:text-white">{tr('files_ai_answers', 'AI answers', 'ចម្លើយ AI')}</h2>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">{tr('files_answers_hint', 'Answers given on the website, with the products they suggested.', 'ចម្លើយដែលបានផ្តល់នៅគេហទំព័រ និងផលិតផលដែលបានណែនាំ។')}</p>
        </div>
        <button type="button" className="btn-secondary shrink-0 whitespace-nowrap text-sm" onClick={loadResponses}>
          <RefreshCw className="mr-2 inline h-4 w-4" />
          {tr('refresh', 'Refresh', 'ស្រស់ថ្មី')}
        </button>
      </div>

      <div className="mt-4 space-y-3">
        {loadingResponses ? <div className="rounded-2xl border border-dashed border-slate-200 px-4 py-8 text-center text-sm text-slate-400">{tr('loading', 'Loading...', 'កំពុងផ្ទុក...')}</div> : null}
        {!loadingResponses && !responses.length ? <div className="rounded-2xl border border-dashed border-slate-200 px-4 py-8 text-center text-sm text-slate-500">{tr('files_no_answers', 'No AI answers yet.', 'មិនទាន់មានចម្លើយ AI ទេ។')}</div> : null}
        {!loadingResponses && responses.length >= limit ? <div className="text-xs text-slate-500">{tr('files_first_n', 'First {count}', '{count} ដំបូង').replace('{count}', String(limit))}</div> : null}
        {responses.map((entry) => {
          const expanded = expandedResponseId === entry.id
          return (
            <article key={entry.id} className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <button
                type="button"
                className="flex w-full items-start justify-between gap-4 text-left"
                onClick={() => setExpandedResponseId((current) => current === entry.id ? null : entry.id)}
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-1 text-xs font-semibold text-slate-600">
                      <Brain className="h-3.5 w-3.5" />
                      {entry.provider_name || entry.provider || 'AI'}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-1 text-xs font-semibold text-slate-600">
                      <Sparkles className="h-3.5 w-3.5" />
                      {entry.model || tr('files_model', 'Model', 'ម៉ូឌែល')}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-1 text-xs font-semibold text-slate-600">
                      {entry.surface || 'portal'}
                    </span>
                  </div>
                  <div className="mt-3 text-sm font-semibold text-slate-900">{entry.question_text || tr('files_no_question', 'No question', 'គ្មានសំណួរ')}</div>
                  <div className="mt-1 line-clamp-2 text-sm text-slate-600">{entry.answer_text || tr('files_no_summary', 'No saved answer.', 'គ្មានចម្លើយរក្សាទុកទេ។')}</div>
                  <div className="mt-2 text-xs text-slate-500">{entry.actor_label || entry.actor_user_name || tr('unknown_user', 'Unknown user', 'មិនស្គាល់អ្នកប្រើប្រាស់')} · {formatDateTime(entry.created_at)}</div>
                </div>
                <span className="mt-1 rounded-full bg-white p-2 text-slate-500">{expanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}</span>
              </button>

              {expanded ? (
                <div className="mt-4 grid gap-4 xl:grid-cols-[0.9fr,1.1fr]">
                  <div className="space-y-4">
                    <div className="rounded-2xl border border-slate-200 bg-white p-4">
                      <div className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-400">{tr('profile', 'Profile', 'ប្រវត្តិរូប')}</div>
                      <div className="mt-2 space-y-2 text-sm text-slate-600">
                        {Object.entries(entry.profile || {}).filter(([, value]) => value).map(([key, value]) => (
                          <div key={key}><span className="font-medium capitalize text-slate-900">{key}:</span> {String(value)}</div>
                        ))}
                        {!Object.entries(entry.profile || {}).filter(([, value]) => value).length ? <div>{tr('no_profile_fields', 'No profile fields were supplied.', 'មិនមានទិន្នន័យប្រវត្តិរូបត្រូវបានផ្តល់ទេ។')}</div> : null}
                      </div>
                    </div>
                    <div className="rounded-2xl border border-slate-200 bg-white p-4">
                      <div className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-400">{tr('files_products_considered', 'Products considered', 'ផលិតផលដែលបានពិចារណា')}</div>
                      {(entry.candidate_products || []).length > 12 ? <div className="mt-1 text-xs text-slate-500">{tr('search_results_shown', '{shown} of {total}', '{shown} នៃ {total}').replace('{shown}', '12').replace('{total}', String((entry.candidate_products || []).length))}</div> : null}
                      <div className="mt-3 space-y-2">
                        {(entry.candidate_products || []).slice(0, 12).map((product) => (
                          <div key={product.id} className="rounded-xl bg-slate-50 px-3 py-2 text-sm text-slate-700">
                            <div className="font-medium text-slate-900">{product.name}</div>
                            <div className="text-xs text-slate-500">{product.brand || tr('files_no_brand', 'No brand', 'គ្មានម៉ាក')} · {product.category || tr('files_no_category', 'No category', 'គ្មានប្រភេទ')}</div>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="space-y-4">
                    <div className="rounded-2xl border border-slate-200 bg-white p-4">
                      <div className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-400">{tr('files_suggestions', 'Suggestions', 'ការណែនាំ')}</div>
                      <div className="mt-3 space-y-3">
                        {(entry.recommendations || []).map((recommendation, index) => (
                          <div key={`${entry.id}-${recommendation.product_id || index}`} className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
                            <div className="flex items-start gap-3">
                              {recommendation.image_path ? (
                                <img src={recommendation.image_path} alt={recommendation.name || ''} className="h-14 w-14 rounded-2xl object-cover" />
                              ) : (
                                <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-white text-slate-400">
                                  <ImageIcon className="h-5 w-5" />
                                </div>
                              )}
                              <div className="min-w-0">
                                <div className="text-sm font-semibold text-slate-900">{recommendation.name}</div>
                                <div className="mt-1 text-xs text-slate-500">{recommendation.brand || tr('files_no_brand', 'No brand', 'គ្មានម៉ាក')} · {recommendation.category || tr('files_no_category', 'No category', 'គ្មានប្រភេទ')}</div>
                                {recommendation.reason ? <div className="mt-2 text-sm text-slate-700">{recommendation.reason}</div> : null}
                                {recommendation.fit_summary ? <div className="mt-2 text-sm text-slate-600">{recommendation.fit_summary}</div> : null}
                                {recommendation.how_to_use ? <div className="mt-2 text-xs text-slate-500">{tr('files_how_to_use', 'How to use', 'របៀបប្រើ')}: {recommendation.how_to_use}</div> : null}
                                {recommendation.cautions ? <div className="mt-1 text-xs text-amber-700">{tr('files_caution', 'Caution', 'ប្រុងប្រយ័ត្ន')}: {recommendation.cautions}</div> : null}
                              </div>
                            </div>
                            {Array.isArray(recommendation.citations) && recommendation.citations.length ? (
                              <div className="mt-3 rounded-xl bg-white px-3 py-2">
                                <div className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-400">{tr('files_sources', 'Sources', 'ប្រភព')}</div>
                                <div className="mt-2 space-y-2">
                                  {recommendation.citations.map((citation, citationIndex) => (
                                    <div key={`${entry.id}-${index}-${citationIndex}`} className="text-xs text-slate-600">
                                      <div className="font-medium text-slate-900">{citation.title || citation.source || citation.url}</div>
                                      <div>{citation.note || citation.source}</div>
                                      {citation.url ? <a href={citation.url} target="_blank" rel="noreferrer" className="text-sky-600 hover:underline">{citation.url}</a> : null}
                                    </div>
                                  ))}
                                </div>
                              </div>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              ) : null}
            </article>
          )
        })}
      </div>
    </section>
  )
}
