'use client';

export default function HomePage() {
  return (
    <div style={{ width: '100%', height: '100dvh', margin: 0, padding: 0 }}>
      <iframe
        src="/google3d.html"
        style={{ width: '100%', height: '100%', border: 'none', display: 'block' }}
        title="OMR Floods Google 3D View"
      />
    </div>
  );
}
