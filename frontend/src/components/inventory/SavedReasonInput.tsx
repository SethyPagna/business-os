import { useState } from 'react'
import SuggestionTextInput, { type SuggestionTextInputProps } from '../shared/SuggestionTextInput.tsx'
import { useT } from '../../AppContext'
import { useSavedStockReasonCatalog } from '../../utils/useSavedStockReasons.ts'

const WORDS = ['loading']

// A stock reason field offering the saved reasons of one type. The list is read only when the field is first opened.
export default function SavedReasonInput({ type, ...field }: Omit<SuggestionTextInputProps, 'options' | 'onRequestOptions' | 'loading'> & { type: 'adjust' | 'transfer' }) {
  const words = useT(WORDS)
  const [asked, setAsked] = useState(false)
  const { reasons, state } = useSavedStockReasonCatalog(type, asked)
  return (
    <SuggestionTextInput
      {...field}
      options={reasons.map((reason) => reason.label)}
      loading={asked && state === 'loading'}
      loadingLabel={words.loading}
      onRequestOptions={() => setAsked(true)}
    />
  )
}
