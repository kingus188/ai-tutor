interface CameraInputProps {
  disabled?: boolean;
  // true 时手机上直接调起后置相机；false 时打开相册选择
  camera?: boolean;
  onFile: (file: File) => void;
}

export function CameraInput({ disabled, camera = true, onFile }: CameraInputProps) {
  return (
    <input
      type="file"
      accept="image/*"
      capture={camera ? "environment" : undefined}
      disabled={disabled}
      onChange={(e) => {
        const file = e.target.files?.[0];
        e.target.value = ""; // 允许连续选同一张图
        if (file) onFile(file);
      }}
    />
  );
}
