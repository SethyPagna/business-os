/** A heading across a table of fixed widths still counts the columns that are hidden beside open details: here they get no width. */
export default function HiddenColumns({ count }: { count: number }) {
  return <>{Array.from({ length: count }, (_, index) => <col key={`hidden-${index}`} className="hidden beside:table-column beside:!w-0" />)}</>
}
