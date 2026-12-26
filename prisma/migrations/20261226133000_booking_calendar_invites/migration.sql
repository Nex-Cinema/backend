-- CreateTable
CREATE TABLE `thu_moi_lich` (
    `MaPhieuDat` VARCHAR(36) NOT NULL,
    `MaLoiMoi` VARCHAR(36) NOT NULL,
    `Email` VARCHAR(255) NOT NULL,
    `NguoiGui` VARCHAR(255) NOT NULL,
    `NgayTao` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `DaMoiLuc` DATETIME(3) NULL,
    `HuyLuc` DATETIME(3) NULL,
    `DaHuyLuc` DATETIME(3) NULL,
    `SoLanThu` INTEGER NOT NULL DEFAULT 0,
    `ThuLaiLuc` DATETIME(3) NULL DEFAULT CURRENT_TIMESTAMP(3),
    `KhoaDen` DATETIME(3) NULL,

    UNIQUE INDEX `thu_moi_lich_MaLoiMoi_key`(`MaLoiMoi`),
    INDEX `thu_moi_lich_ThuLaiLuc_idx`(`ThuLaiLuc`),
    PRIMARY KEY (`MaPhieuDat`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `thu_moi_lich` ADD CONSTRAINT `thu_moi_lich_MaPhieuDat_fkey` FOREIGN KEY (`MaPhieuDat`) REFERENCES `phieu_dat_ve`(`MaPhieuDat`) ON DELETE CASCADE ON UPDATE CASCADE;
