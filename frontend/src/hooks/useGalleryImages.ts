import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { galleryApi, type GalleryStatus, type GalleryFilters } from '@/api/gallery'

export const useGalleryImages = (
  status: GalleryStatus,
  page: number = 1,
  perPage: number = 20,
  projectId?: string,
  filters: GalleryFilters = {},
) => {
  return useQuery({
    queryKey: ['gallery', status, page, perPage, projectId ?? 'all', filters],
    queryFn: () => galleryApi.getImages({ status, page, per_page: perPage, project_id: projectId, ...filters }),
  })
}

export const useGalleryPersonas = () => {
  return useQuery({
    queryKey: ['gallery', 'personas'],
    queryFn: galleryApi.getPersonas,
    staleTime: 30000,
  })
}

export const useGalleryStats = (projectId?: string) => {
  return useQuery({
    queryKey: ['gallery', 'stats', projectId ?? 'all'],
    queryFn: () => galleryApi.getStats({ project_id: projectId }),
    staleTime: 30000,
  })
}

export const useApproveImages = () => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ filenames, renameMap }: { filenames: string[]; renameMap?: Record<string, string> }) =>
      galleryApi.approve(filenames, renameMap),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['gallery'] })
    },
  })
}

export const useDisapproveImages = () => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (filenames: string[]) => galleryApi.disapprove(filenames),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['gallery'] })
    },
  })
}

export const useUndoImages = () => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ filenames, fromStatus }: { filenames: string[]; fromStatus: 'approved' | 'disapproved' }) =>
      galleryApi.undo(filenames, fromStatus),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['gallery'] })
    },
  })
}

export const useDeleteImages = () => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ filenames, status }: { filenames: string[]; status: GalleryStatus }) =>
      galleryApi.deleteImages(filenames, status),
    onSuccess: () => {
      // The 'gallery' key covers both the list and the stats query, so counts
      // and the grid both refresh after a permanent delete.
      queryClient.invalidateQueries({ queryKey: ['gallery'] })
    },
  })
}
