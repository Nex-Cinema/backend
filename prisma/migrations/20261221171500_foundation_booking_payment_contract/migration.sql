-- DropForeignKey
ALTER TABLE `phieu_dat_ve` DROP FOREIGN KEY `phieu_dat_ve_MaKhachHang_fkey`;

-- AlterTable
ALTER TABLE `giao_dich` ADD COLUMN `HetHanLuc` DATETIME(3) NULL,
    ADD COLUMN `PaymentUrl` TEXT NULL,
    ADD COLUMN `QrCode` TEXT NULL;

-- AlterTable
ALTER TABLE `lich_su_hoan_tien` ADD COLUMN `LyDoTuChoi` TEXT NULL;

-- AlterTable
ALTER TABLE `phieu_dat_ve` ADD COLUMN `HetHanLuc` DATETIME(3) NULL,
    ADD COLUMN `IdempotencyKey` VARCHAR(100) NULL,
    MODIFY `TrangThai` ENUM('CHO_THANH_TOAN', 'DA_THANH_TOAN', 'CHO_HOAN_TIEN', 'DA_HUY', 'HET_HAN') NOT NULL;

-- CreateIndex
CREATE INDEX `ghe_suat_chieu_TrangThai_ThoiGianGiuGhe_idx` ON `ghe_suat_chieu`(`TrangThai`, `ThoiGianGiuGhe`);

-- CreateIndex
CREATE UNIQUE INDEX `ghe_suat_chieu_MaSuatChieu_MaGhe_key` ON `ghe_suat_chieu`(`MaSuatChieu`, `MaGhe`);

-- CreateIndex
CREATE INDEX `giao_dich_MaGiaoDichNgoai_idx` ON `giao_dich`(`MaGiaoDichNgoai`);

-- CreateIndex
CREATE UNIQUE INDEX `giao_dich_PhuongThuc_MaGiaoDichNgoai_key` ON `giao_dich`(`PhuongThuc`, `MaGiaoDichNgoai`);

-- CreateIndex
CREATE UNIQUE INDEX `phieu_dat_ve_IdempotencyKey_key` ON `phieu_dat_ve`(`IdempotencyKey`);

-- CreateIndex
CREATE INDEX `phieu_dat_ve_TrangThai_HetHanLuc_idx` ON `phieu_dat_ve`(`TrangThai`, `HetHanLuc`);

-- AddForeignKey
ALTER TABLE `phieu_dat_ve` ADD CONSTRAINT `phieu_dat_ve_MaKhachHang_fkey` FOREIGN KEY (`MaKhachHang`) REFERENCES `khach_hang`(`MaKhachHang`) ON DELETE SET NULL ON UPDATE CASCADE;

-- RenameIndex
ALTER TABLE `ghe_suat_chieu` RENAME INDEX `ghe_suat_chieu_MaTaiKhoanGiu_fkey` TO `ghe_suat_chieu_MaTaiKhoanGiu_idx`;
