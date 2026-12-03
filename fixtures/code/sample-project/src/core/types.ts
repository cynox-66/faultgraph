export interface UserSession {
  userId: string;
  token: string;
  issuedAt: number;
}

export interface ApiResponse {
  status: number;
  body: string;
}
