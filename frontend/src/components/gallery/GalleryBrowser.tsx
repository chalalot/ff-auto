// One status of the gallery, browsable: bulk bar, grid, pagination, detail
// modal, delete confirmation. Extracted from GalleryPage so the Flow surface's
// Image Review panel (pending) and the Library's Approved/Disapproved tabs are
// the same component with a different `status`.
import React, { useState } from 'react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Slider } from '@/components/ui/slider'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { evaluationsApi } from '@/api/evaluations'
import {
  useGalleryImages, useGalleryPersonas,
  useApproveImages, useDisapproveImages, useUndoImages, useDeleteImages
} from '@/hooks/useGalleryImages'
import { galleryApi, type GalleryStatus, type GalleryFilters } from '@/api/gallery'
import { ImageMetadataDetails } from '@/components/gallery/ImageMetadataDetails'
import { useProjectId } from '@/hooks/useProjectId'
import { useMutation } from '@tanstack/react-query'
import { formatDistanceToNow } from 'date-fns'
import {
  CheckCircle, XCircle, RotateCcw, Download, RefreshCw,
  Image as ImageIcon, Loader2, ChevronLeft, ChevronRight,
  LayoutGrid, Info, X, Sparkles, Trash2, Filter, FilterX
} from 'lucide-react'
import type { ImageMetadata, GalleryImage } from '@/types'
import type { EvaluationResult } from '@/types/evaluation'

const ITEMS_PER_PAGE = 20

const formatDimension = (dimension: string) =>
  dimension
    .split('_')
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')

export const GalleryBrowser: React.FC<{
  status: GalleryStatus
  /** Fired after images leave this status, so the caller can toast or nudge. */
  onAfterAction?: (action: 'approve' | 'disapprove' | 'undo', filenames: string[]) => void
}> = ({ status, onAfterAction }) => {
  const projectId = useProjectId() ?? undefined
  const [page, setPage] = useState(1)
  const [selectedImages, setSelectedImages] = useState<Set<string>>(new Set())
  const [renameMap, setRenameMap] = useState<Record<string, string>>({})
  const [columns, setColumns] = useState(4)
  const [detailImage, setDetailImage] = useState<GalleryImage | null>(null)
  // Filenames staged for permanent deletion; non-null opens the confirm dialog.
  const [pendingDelete, setPendingDelete] = useState<string[] | null>(null)

  // Switching projects re-scopes the list; snap back to page 1 so we never
  // land on a now-out-of-range page (e.g. page 3 of a much smaller project).
  React.useEffect(() => { setPage(1) }, [projectId])

  const [persona, setPersona] = useState('all')
  const [search, setSearch] = useState('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [sort, setSort] = useState<'newest' | 'oldest'>('newest')

  const filters: GalleryFilters = {
    persona: persona !== 'all' ? persona : undefined,
    search: search || undefined,
    date_from: dateFrom || undefined,
    date_to: dateTo || undefined,
    sort,
  }
  const hasActiveFilters = Boolean(filters.persona || filters.search || filters.date_from || filters.date_to || sort !== 'newest')

  const { data: gallery, isLoading, refetch } = useGalleryImages(status, page, ITEMS_PER_PAGE, projectId, filters)
  const { data: personas } = useGalleryPersonas()
  const approveMutation = useApproveImages()
  const disapproveMutation = useDisapproveImages()
  const undoMutation = useUndoImages()
  const deleteMutation = useDeleteImages()

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return
    await deleteMutation.mutateAsync({ filenames: pendingDelete, status })
    setSelectedImages(prev => {
      const next = new Set(prev)
      pendingDelete.forEach(f => next.delete(f))
      return next
    })
    setPendingDelete(null)
  }

  const clearFilters = () => {
    setPersona('all')
    setSearch('')
    setDateFrom('')
    setDateTo('')
    setSort('newest')
    setPage(1)
  }

  const toggleImage = (filename: string) => {
    setSelectedImages(prev => {
      const next = new Set(prev)
      if (next.has(filename)) next.delete(filename)
      else next.add(filename)
      return next
    })
  }

  const handleApprove = async () => {
    const filenames = Array.from(selectedImages)
    await approveMutation.mutateAsync({
      filenames,
      renameMap: Object.fromEntries(
        Object.entries(renameMap).filter(([k]) => selectedImages.has(k))
      ),
    })
    setSelectedImages(new Set())
    setRenameMap({})
    onAfterAction?.('approve', filenames)
  }

  const handleDisapprove = async () => {
    const filenames = Array.from(selectedImages)
    await disapproveMutation.mutateAsync(filenames)
    setSelectedImages(new Set())
    onAfterAction?.('disapprove', filenames)
  }

  const handleUndo = () => {
    const filenames = Array.from(selectedImages)
    undoMutation.mutate({ filenames, fromStatus: status as 'approved' | 'disapproved' })
    onAfterAction?.('undo', filenames)
  }

  const handleDownloadZip = async () => {
    const blob = await galleryApi.downloadZip(Array.from(selectedImages))
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'images.zip'
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="flex flex-col min-h-0 flex-1">
      {/* Bulk Actions */}
      {selectedImages.size > 0 && (
        // Sticky, not just first-in-flow: the browser can sit inside a page-level
        // scroll container (Flow › Image Review), where a static bar would scroll
        // away and take Approve with it.
        <div className="sticky top-0 z-20 px-4 py-2 bg-muted border-b flex items-center gap-2 shrink-0">
          <Badge variant="secondary">{selectedImages.size} selected</Badge>
          {status === 'pending' && (
            <>
              <Button size="sm" variant="success" onClick={handleApprove} isLoading={approveMutation.isPending}>
                <CheckCircle className="w-4 h-4 mr-2" />Approve
              </Button>
              <Button size="sm" variant="destructive" onClick={handleDisapprove} isLoading={disapproveMutation.isPending}>
                <XCircle className="w-4 h-4 mr-2" />Disapprove
              </Button>
            </>
          )}
          {status === 'approved' && (
            <Button size="sm" variant="outline" onClick={handleUndo}>
              <RotateCcw className="w-4 h-4 mr-2" />Undo
            </Button>
          )}
          {status === 'disapproved' && (
            <Button size="sm" variant="outline" onClick={handleUndo}>
              <RotateCcw className="w-4 h-4 mr-2" />Recover
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={handleDownloadZip}>
            <Download className="w-4 h-4 mr-2" />Download ZIP
          </Button>
          <Button size="sm" variant="destructive" onClick={() => setPendingDelete(Array.from(selectedImages))}>
            <Trash2 className="w-4 h-4 mr-2" />Delete
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setSelectedImages(new Set())}>Clear</Button>
        </div>
      )}

      <div className="flex-1 overflow-auto px-4 pb-4">
        <div className="flex items-center gap-2 flex-wrap pt-3">
          <Filter className="w-4 h-4 text-muted-foreground shrink-0" />

          <Select
            value={persona}
            onValueChange={(v) => { setPersona(v); setPage(1) }}
          >
            <SelectTrigger className="w-40 h-9">
              <SelectValue placeholder="Persona" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All personas</SelectItem>
              {(personas || []).map(p => (
                <SelectItem key={p} value={p}>{p}</SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Input
            placeholder="Search filename..."
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1) }}
            className="h-9 w-44"
          />

          <div className="flex items-center gap-1">
            <Input
              type="date"
              value={dateFrom}
              onChange={(e) => { setDateFrom(e.target.value); setPage(1) }}
              className="h-9 w-36"
            />
            <span className="text-xs text-muted-foreground">to</span>
            <Input
              type="date"
              value={dateTo}
              onChange={(e) => { setDateTo(e.target.value); setPage(1) }}
              className="h-9 w-36"
            />
          </div>

          <Select
            value={sort}
            onValueChange={(v) => { setSort(v as 'newest' | 'oldest'); setPage(1) }}
          >
            <SelectTrigger className="w-32 h-9">
              <SelectValue placeholder="Sort" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="newest">Newest first</SelectItem>
              <SelectItem value="oldest">Oldest first</SelectItem>
            </SelectContent>
          </Select>

          {hasActiveFilters && (
            <Button variant="ghost" size="sm" onClick={clearFilters}>
              <FilterX className="w-4 h-4 mr-2" />Clear filters
            </Button>
          )}

          <Button variant="outline" size="sm" className="ml-auto" onClick={() => refetch()}>
            <RefreshCw className="w-4 h-4 mr-2" />Refresh
          </Button>
        </div>

        <ImageGrid
          images={gallery?.items || []}
          status={status}
          isLoading={isLoading}
          selectedImages={selectedImages}
          renameMap={renameMap}
          columns={columns}
          onColumnsChange={setColumns}
          onToggle={toggleImage}
          onRename={(filename, value) => setRenameMap(prev => ({ ...prev, [filename]: value }))}
          onSelectAll={() => setSelectedImages(new Set((gallery?.items || []).map(i => i.filename)))}
          onClearAll={() => setSelectedImages(new Set())}
          onShowDetail={setDetailImage}
          onRequestDelete={(filename) => setPendingDelete([filename])}
          onAction={async (action, filename) => {
            if (action === 'approve') {
              await approveMutation.mutateAsync({
                filenames: [filename],
                renameMap: renameMap[filename] ? { [filename]: renameMap[filename] } : undefined,
              })
              onAfterAction?.('approve', [filename])
            }
            if (action === 'disapprove') {
              await disapproveMutation.mutateAsync([filename])
              onAfterAction?.('disapprove', [filename])
            }
            if (action === 'undo-approved') await undoMutation.mutateAsync({ filenames: [filename], fromStatus: 'approved' })
            if (action === 'undo-disapproved') await undoMutation.mutateAsync({ filenames: [filename], fromStatus: 'disapproved' })
          }}
        />

        {/* Pagination */}
        {gallery && gallery.pages > 1 && (
          <div className="flex items-center justify-center gap-2 mt-4">
            <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>
              <ChevronLeft className="w-4 h-4" />
            </Button>
            <span className="text-sm text-muted-foreground">
              Page {page} of {gallery.pages} ({gallery.total} total)
            </span>
            <Button variant="outline" size="sm" disabled={page >= gallery.pages} onClick={() => setPage(p => p + 1)}>
              <ChevronRight className="w-4 h-4" />
            </Button>
          </div>
        )}
      </div>

      {detailImage && (
        <ImageDetailModal
          image={detailImage}
          status={status}
          onClose={() => setDetailImage(null)}
        />
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        destructive
        title={
          pendingDelete && pendingDelete.length > 1
            ? `Delete ${pendingDelete.length} images?`
            : 'Delete this image?'
        }
        description="This permanently removes the file and its evaluations and cannot be undone."
        confirmLabel="Delete"
        isLoading={deleteMutation.isPending}
        onConfirm={handleConfirmDelete}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  )
}

interface ImageGridProps {
  images: GalleryImage[]
  status: GalleryStatus
  isLoading: boolean
  selectedImages: Set<string>
  renameMap: Record<string, string>
  columns: number
  onColumnsChange: (n: number) => void
  onToggle: (filename: string) => void
  onRename: (filename: string, value: string) => void
  onSelectAll: () => void
  onClearAll: () => void
  onShowDetail: (image: GalleryImage) => void
  onRequestDelete: (filename: string) => void
  onAction: (action: string, filename: string) => Promise<void>
}

const ImageGrid: React.FC<ImageGridProps> = ({
  images, status, isLoading, selectedImages, renameMap,
  columns, onColumnsChange,
  onToggle, onRename, onSelectAll, onClearAll, onShowDetail, onRequestDelete, onAction
}) => {
  if (isLoading) return (
    <div className="flex items-center justify-center h-48">
      <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
    </div>
  )

  if (images.length === 0) return (
    <div className="text-center py-16 text-muted-foreground">
      <ImageIcon className="w-12 h-12 mx-auto mb-4 opacity-50" />
      <p>No {status} images</p>
    </div>
  )

  return (
    <>
      <div className="flex items-center gap-2 mb-4 mt-2 flex-wrap">
        <Button variant="outline" size="sm" onClick={onSelectAll}>Select All</Button>
        <Button variant="outline" size="sm" onClick={onClearAll}>Clear</Button>
        <span className="text-sm text-muted-foreground">{images.length} images</span>
        <div className="flex items-center gap-2 ml-auto">
          <LayoutGrid className="w-4 h-4 text-muted-foreground" />
          <span className="text-xs text-muted-foreground w-5 text-center">{columns}</span>
          <Slider
            min={2}
            max={8}
            step={1}
            value={[columns]}
            onValueChange={([v]) => onColumnsChange(v)}
            className="w-28"
          />
        </div>
      </div>
      <div className="gap-3" style={{ display: 'grid', gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
        {images.map(img => (
          <ImageCard
            key={img.filename}
            image={img}
            status={status}
            isSelected={selectedImages.has(img.filename)}
            renameValue={renameMap[img.filename] || ''}
            onToggle={() => onToggle(img.filename)}
            onRename={(v) => onRename(img.filename, v)}
            onAction={(action) => onAction(action, img.filename)}
            onShowDetail={() => onShowDetail(img)}
            onRequestDelete={() => onRequestDelete(img.filename)}
          />
        ))}
      </div>
    </>
  )
}

// ---------------------------------------------------------------------------
// ImageDetailModal
// ---------------------------------------------------------------------------

interface ImageDetailModalProps {
  image: GalleryImage
  status: GalleryStatus
  onClose: () => void
}

const ImageDetailModal: React.FC<ImageDetailModalProps> = ({ image, status, onClose }) => {
  const [metadata, setMetadata] = useState<ImageMetadata | null>(null)
  const [loading, setLoading] = useState(true)
  const [evaluation, setEvaluation] = useState<EvaluationResult | null>(null)
  const [evaluationLoading, setEvaluationLoading] = useState(true)
  const [detailTab, setDetailTab] = useState<'details' | 'evaluator'>('details')
  const backdropPointerStartedRef = React.useRef(false)
  const scrollRef = React.useRef<HTMLDivElement>(null)
  const refImageUrl = galleryApi.getRefImageUrl(image.filename, status)

  const loadSavedEvaluation = React.useCallback(async () => {
    setEvaluationLoading(true)
    try {
      const result = await evaluationsApi.list({ limit: 1, media_path: image.path })
      setEvaluation(result.items[0] || null)
    } catch {
      setEvaluation(null)
    } finally {
      setEvaluationLoading(false)
    }
  }, [image.path])

  const evaluateMutation = useMutation({
    mutationFn: () =>
      evaluationsApi.create({
        media_type: 'image',
        media_path: image.path,
        prompt: metadata?.prompt || undefined,
      }),
    onSuccess: setEvaluation,
    onError: () => {
      void loadSavedEvaluation()
    },
  })

  React.useEffect(() => {
    setLoading(true)
    setEvaluation(null)
    setEvaluationLoading(true)
    setDetailTab('details')
    galleryApi.getMetadata(image.filename, status)
      .then(setMetadata)
      .catch(() => setMetadata(null))
      .finally(() => setLoading(false))

    void loadSavedEvaluation()
  }, [image.filename, image.path, loadSavedEvaluation, status])

  // Switching tabs swaps in differently-sized content; anchor the dialog back
  // to the top so the new tab isn't shown mid-scroll.
  React.useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 })
  }, [detailTab])

  React.useEffect(() => {
    if (evaluation?.status !== 'pending') return
    const intervalId = window.setInterval(() => {
      void loadSavedEvaluation()
    }, 5000)
    return () => window.clearInterval(intervalId)
  }, [evaluation?.status, loadSavedEvaluation])

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/70 py-[5vh]"
      onPointerDownCapture={(e) => {
        backdropPointerStartedRef.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        if (backdropPointerStartedRef.current && e.target === e.currentTarget) onClose()
        backdropPointerStartedRef.current = false
      }}
    >
      <div
        ref={scrollRef}
        className="bg-background rounded-xl shadow-2xl w-full max-w-4xl max-h-[90vh] overflow-y-auto p-6 relative"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          onClick={onClose}
          className="absolute top-4 right-4 text-muted-foreground hover:text-foreground"
        >
          <X className="w-5 h-5" />
        </button>

        <h2 className="text-base font-semibold mb-4 pr-6 truncate">{image.filename}</h2>

        <Tabs
          value={detailTab}
          onValueChange={(value) => setDetailTab(value === 'evaluator' ? 'evaluator' : 'details')}
          className="space-y-4"
        >
          <TabsList>
            <TabsTrigger value="details">Details</TabsTrigger>
            <TabsTrigger value="evaluator">Evaluator</TabsTrigger>
          </TabsList>

          <TabsContent value="details" className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <p className="text-xs text-muted-foreground mb-1">Generated</p>
                <img
                  src={galleryApi.getThumbnailUrl(image.filename, status)}
                  alt="generated"
                  className="w-full rounded-lg object-cover"
                />
              </div>

              <div>
                <p className="text-xs text-muted-foreground mb-1">Reference</p>
                <img
                  src={refImageUrl}
                  alt="reference"
                  className="w-full rounded-lg object-cover"
                  onError={(e) => {
                    (e.currentTarget as HTMLImageElement).style.display = 'none'
                    const sibling = e.currentTarget.nextElementSibling as HTMLElement | null
                    if (sibling) sibling.style.display = 'flex'
                  }}
                />
                <div className="hidden items-center justify-center h-32 rounded-lg bg-muted text-xs text-muted-foreground">
                  No reference image
                </div>
              </div>
            </div>

            <div className="space-y-3">
              <ImageMetadataDetails metadata={metadata} loading={loading} />
            </div>
          </TabsContent>

          <TabsContent value="evaluator" className="space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-sm font-medium">Production evaluator</p>
                <p className="text-xs text-muted-foreground">
                  {evaluationLoading
                    ? 'Loading saved result...'
                    : evaluation
                    ? `${evaluation.model} · ${evaluation.rubric_version}`
                    : 'LLM production rubric'}
                </p>
              </div>
              <Button
                size="sm"
                onClick={() => evaluateMutation.mutate()}
                disabled={loading}
                isLoading={evaluateMutation.isPending}
              >
                <Sparkles className="w-4 h-4 mr-2" />
                Evaluate
              </Button>
            </div>

            {evaluationLoading && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="w-4 h-4 animate-spin" /> Loading saved evaluation...
              </div>
            )}

            {evaluateMutation.isError && (
              <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
                {(evaluateMutation.error as Error).message}
              </div>
            )}

            {evaluation?.status === 'pending' && (
              <div className="flex items-center gap-2 rounded-md border p-3 text-sm text-muted-foreground">
                <Loader2 className="w-4 h-4 animate-spin" /> Evaluation is still pending.
              </div>
            )}

            {evaluation?.status === 'failed' && (
              <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
                {evaluation.error_message || 'Evaluation failed'}
              </div>
            )}

            {evaluation?.status === 'completed' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline">Score {evaluation.overall_score?.toFixed(2)}/5</Badge>
                  <Badge variant="secondary">{evaluation.status}</Badge>
                </div>

                {evaluation.summary && (
                  <p className="text-sm text-muted-foreground">{evaluation.summary}</p>
                )}

                <div className="space-y-3">
                  {evaluation.scores.map(score => (
                    <div key={score.dimension} className="rounded-md border p-3">
                      <div className="flex items-center justify-between gap-3">
                        <p className="text-sm font-medium">{formatDimension(score.dimension)}</p>
                        <Badge variant="outline">{score.score}/5</Badge>
                      </div>
                      <p className="mt-2 text-sm text-muted-foreground">{score.rationale}</p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </TabsContent>
        </Tabs>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// ImageCard
// ---------------------------------------------------------------------------

interface ImageCardProps {
  image: GalleryImage
  status: GalleryStatus
  isSelected: boolean
  renameValue: string
  onToggle: () => void
  onRename: (value: string) => void
  onAction: (action: string) => Promise<void>
  onShowDetail: () => void
  onRequestDelete: () => void
}

const ImageCard: React.FC<ImageCardProps> = ({
  image, status, isSelected, renameValue, onToggle, onRename, onAction, onShowDetail, onRequestDelete
}) => {
  const [actionLoading, setActionLoading] = useState<string | null>(null)
  const thumbnailUrl = galleryApi.getThumbnailUrl(image.filename, status)

  const handleAction = async (action: string) => {
    setActionLoading(action)
    try {
      await onAction(action)
    } finally {
      setActionLoading(null)
    }
  }

  // Use created_at to show relative time, with fallback
  const timeAgo = React.useMemo(() => {
    try {
      return formatDistanceToNow(new Date(image.created_at), { addSuffix: true })
    } catch {
      return ''
    }
  }, [image.created_at])

  return (
    <div className={`relative rounded-lg border-2 overflow-hidden group transition-all
      ${isSelected ? 'border-primary shadow-md' : 'border-transparent hover:border-muted-foreground/30'}`}
    >
      <div className="aspect-[9/16] bg-muted relative cursor-pointer" onClick={onToggle}>
        <img
          src={thumbnailUrl}
          alt={image.filename}
          className="w-full h-full object-cover"
          loading="lazy"
        />
        <div className="absolute top-2 left-2">
          <Checkbox
            checked={isSelected}
            onCheckedChange={() => onToggle()}
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      </div>

      <div className="p-2 space-y-1.5">
        <p className="text-xs truncate text-muted-foreground" title={image.filename}>
          {image.filename}
        </p>
        <div className="flex items-center gap-1.5">
          {timeAgo && (
            <p className="text-xs text-muted-foreground/70">{timeAgo}</p>
          )}
          {image.persona && (
            <Badge variant="outline" className="text-[10px] px-1 py-0 h-4">{image.persona}</Badge>
          )}
        </div>

        {/* Rename input for pending */}
        {status === 'pending' && (
          <Input
            placeholder="Rename..."
            value={renameValue}
            onChange={(e) => onRename(e.target.value)}
            className="h-6 text-xs"
            onClick={(e) => e.stopPropagation()}
          />
        )}

        {/* Action buttons */}
        <div className="flex gap-1">
          {status === 'pending' && (
            <>
              <Button
                size="sm"
                variant="success"
                className="flex-1 h-7 text-xs"
                onClick={(e) => { e.stopPropagation(); void handleAction('approve') }}
                isLoading={actionLoading === 'approve'}
              >
                <CheckCircle className="w-3 h-3 mr-1" />OK
              </Button>
              <Button
                size="sm"
                variant="destructive"
                className="flex-1 h-7 text-xs"
                onClick={(e) => { e.stopPropagation(); void handleAction('disapprove') }}
                isLoading={actionLoading === 'disapprove'}
              >
                <XCircle className="w-3 h-3 mr-1" />No
              </Button>
            </>
          )}
          {status === 'approved' && (
            <Button
              size="sm"
              variant="outline"
              className="flex-1 h-7 text-xs"
              onClick={(e) => { e.stopPropagation(); void handleAction('undo-approved') }}
              isLoading={actionLoading === 'undo-approved'}
            >
              <RotateCcw className="w-3 h-3 mr-1" />Undo
            </Button>
          )}
          {status === 'disapproved' && (
            <Button
              size="sm"
              variant="outline"
              className="flex-1 h-7 text-xs"
              onClick={(e) => { e.stopPropagation(); void handleAction('undo-disapproved') }}
              isLoading={actionLoading === 'undo-disapproved'}
            >
              <RotateCcw className="w-3 h-3 mr-1" />Recover
            </Button>
          )}
          <button
            className="flex items-center justify-center h-7 w-7 rounded-md border border-input hover:bg-accent transition-colors"
            onClick={(e) => { e.stopPropagation(); onShowDetail() }}
            title="View metadata"
          >
            <Info className="w-3 h-3" />
          </button>
          <a
            href={galleryApi.getDownloadUrl(image.filename)}
            download
            className="flex items-center justify-center h-7 w-7 rounded-md border border-input hover:bg-accent transition-colors"
            onClick={(e) => e.stopPropagation()}
          >
            <Download className="w-3 h-3" />
          </a>
          <button
            className="flex items-center justify-center h-7 w-7 rounded-md border border-input text-muted-foreground hover:bg-destructive/10 hover:text-destructive hover:border-destructive/40 transition-colors"
            onClick={(e) => { e.stopPropagation(); onRequestDelete() }}
            title="Delete permanently"
          >
            <Trash2 className="w-3 h-3" />
          </button>
        </div>
      </div>
    </div>
  )
}
