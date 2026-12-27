-- CreateTable
CREATE TABLE `thu_bien_nhan` (
    `MaPhieuDat` VARCHAR(36) NOT NULL,
    `MaGiaoDich` VARCHAR(36) NOT NULL,
    `Email` VARCHAR(255) NOT NULL,
    `NguoiGui` VARCHAR(255) NOT NULL,
    `NgayTao` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `DaGuiLuc` DATETIME(3) NULL,
    `SoLanThu` INTEGER NOT NULL DEFAULT 0,
    `ThuLaiLuc` DATETIME(3) NULL,
    `KhoaDen` DATETIME(3) NULL,

    UNIQUE INDEX `thu_bien_nhan_MaGiaoDich_key`(`MaGiaoDich`),
    INDEX `thu_bien_nhan_ThuLaiLuc_idx`(`ThuLaiLuc`),
    PRIMARY KEY (`MaPhieuDat`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `thu_bien_nhan` ADD CONSTRAINT `thu_bien_nhan_MaPhieuDat_fkey` FOREIGN KEY (`MaPhieuDat`) REFERENCES `phieu_dat_ve`(`MaPhieuDat`) ON DELETE CASCADE ON UPDATE CASCADE;
