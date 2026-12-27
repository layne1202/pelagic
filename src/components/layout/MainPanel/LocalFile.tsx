"use client";
import React, {ChangeEvent, useState} from 'react'
import { Input } from '@/components/ui/input'
import { useGlobalStore } from '@/stores/GlobalStore';
import { loadNetCDF, NETCDF_EXT_REGEX } from '@/data/loaders/loadNetCDF';
import { loadNativeNetCDF } from '@/data/loaders/loadNativeNetCDF';
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from '@/components/ui/alert';
import { isMobile } from '../MobileUIHider';
import { loadGeoTiff, GEOTIFF_EXT_REGEX } from '@/data/loaders/loadGeoTiff';

interface LocalNCType {
  setOpenVariables: (open: boolean) => void;
}

const LocalFile = ({ setOpenVariables}:LocalNCType) => {
    const {setStatus } = useGlobalStore.getState()
    const [ncError, setError] = useState<string | null>(null);

	const handleFileSelect = async (event: ChangeEvent<HTMLInputElement>) => {
		setError(null);
		const files = event.target.files;
		if (!files || files.length === 0) { setStatus(null); return; }
		const file = files[0];
    const isGeoTiff = GEOTIFF_EXT_REGEX.test(file.name)
    if (isGeoTiff){
      try{
        if (!(await loadGeoTiff(file))) throw new Error('Could not open GeoTIFF');
        setOpenVariables(true)
      } catch (e) {
        setError("Failed to load file:")
      }
    } else{
      try {
        const bridge = (window as unknown as { browzarrDesktop?: { isDesktop?: boolean; getPathForFile?: (f: File) => string } }).browzarrDesktop;
        if (bridge?.isDesktop) {
          const nativePath = bridge.getPathForFile?.(file) || '';
          if (nativePath) {
            if (!(await loadNativeNetCDF(nativePath))) throw new Error('Could not open scientific dataset');
            setOpenVariables(true);
            return;
          }
        }
        if (/\.mat$/i.test(file.name)) {
          throw new Error('MATLAB .mat files require the Pelagic desktop app');
        }
        if (!(await loadNetCDF(file))) throw new Error('Could not open NetCDF');
        setOpenVariables(true)
      } catch (e) {
        setError(`Failed to load file: ${e instanceof Error ? e.message : String(e)}`);
      }
      };
    }
  return (
    <div className="w-full">
      <Input
        type="file"
        id="filepicker"
        className="w-full hover:drop-shadow-md hover:scale-[102%] cursor-pointer transition-all duration-100 ease-out"
        accept={isMobile() ? '' : '.nc,.netcdf,.nc3,.nc4,.mat,.tif,.tiff,.geotiff,.gtif'}
        onChange={handleFileSelect}
      />
        {ncError && (
        <Alert variant="destructive" className='border-0 mt-1'>
          <AlertTitle>Hey!</AlertTitle>
          <AlertDescription>
            {ncError}
          </AlertDescription>
        </Alert>
      )}
    </div>
  )
}

export default LocalFile
