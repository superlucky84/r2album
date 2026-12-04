export type UserRole = 'admin' | 'viewer';
export type UserApprovalStatus = 'pending' | 'approved' | 'rejected';
export type MediaType = 'image' | 'video';
export type ImageSortOrder = 'taken_desc' | 'size_desc';

export interface AuthUser {
  email: string;
  name: string;
  role: UserRole;
}

export interface AllowedUserRecord {
  email: string;
  name: string;
  role: UserRole;
  status: UserApprovalStatus;
  note: string;
  createdAt: number;
  updatedAt: number;
  isBootstrapAdmin?: boolean;
}

export type MeResponse =
  | {
      authenticated: false;
    }
  | {
      authenticated: true;
      user: AuthUser;
    };

export type AuthErrorCode =
  | 'unauthorized'
  | 'rejected'
  | 'signup_closed'
  | 'invalid_state'
  | 'unverified_email'
  | 'oauth_denied'
  | 'oauth_failed';

export type AuthStatusCode = 'pending';

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
  };
}

export interface HealthResponse {
  ok: true;
  service: string;
  timestamp: number;
}

export interface AlbumSummary {
  id: string;
  name: string;
  description: string;
  imageCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface TagSummary {
  id: number;
  name: string;
  imageCount: number;
}

export interface ImageItem {
  id: string;
  mediaType: MediaType;
  durationMs: number;
  albumId: string | null;
  albumName: string | null;
  caption: string;
  tags: string[];
  takenAt: number;
  hasExifDate: boolean;
  uploadedAt: number;
  width: number;
  height: number;
  sizeBytes?: number;
  thumbUrl: string;
  displayUrl: string;
}

export interface FrameItem {
  id: string;
  mediaType: MediaType;
  durationMs: number;
  caption: string;
  takenAt: number;
  width: number;
  height: number;
  sizeBytes?: number;
  thumbUrl: string;
  displayUrl: string;
}

export interface FiltersResponse {
  albums: AlbumSummary[];
  tags: TagSummary[];
  years?: YearGroupSummary[];
  totalImages: number;
  totalPhotos?: number;
  totalVideos?: number;
}

export interface YearGroupSummary {
  year: number;
  count: number;
}

export interface ImagesRangeResponse {
  total: number;
  offset: number;
  limit: number;
  items: ImageItem[];
  years?: YearGroupSummary[];
}

export interface FrameIdsResponse {
  total: number;
  items: FrameItem[];
}

export interface AdminStatsResponse {
  totalImages: number;
  totalPhotos?: number;
  totalVideos?: number;
  totalDisplayBytes: number;
  totalThumbBytes: number;
  totalBytes: number;
  freeTierBytes: number;
  storageCapBytes?: number;
  usageRatio: number;
  pendingUsers: number;
}

export interface AdminUsersResponse {
  pendingCount: number;
  users: AllowedUserRecord[];
}
