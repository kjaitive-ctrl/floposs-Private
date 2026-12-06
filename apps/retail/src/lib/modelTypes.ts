// 촬영 모델 (마이그 196). 추가·수정 = 회계 > 외주용역비 탭 (모델 = 3.3% 프리랜서, 마이그 263)
export type Model = {
  id: string;
  tenant_id: string;
  name: string;
  height: number | null;
  weight: number | null;
  top_size: string | null;
  bottom_size: string | null;
  shoe_size: number | null;
  body_type: string | null;
  phone: string | null;
  is_active: boolean;
};
