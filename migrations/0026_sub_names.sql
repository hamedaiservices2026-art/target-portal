-- One name per sub category: packs tagged "CSD_SSNR" (or "CSD SSNR") are SSNR; the same for MSPET and PMIX.
UPDATE packs SET sub = 'SSNR' WHERE replace(replace(replace(upper(sub), '_', ''), ' ', ''), '-', '') = 'CSDSSNR';
UPDATE packs SET sub = 'MSPET' WHERE replace(replace(replace(upper(sub), '_', ''), ' ', ''), '-', '') = 'CSDMSPET';
UPDATE packs SET sub = 'PMIX' WHERE replace(replace(replace(upper(sub), '_', ''), ' ', ''), '-', '') = 'CSDPMIX';
