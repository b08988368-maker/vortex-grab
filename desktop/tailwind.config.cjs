/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Matte Mercedes-AMG "Magno" palette
        canvas: '#0A0B0D', // Matte Obsidian Carbon
        surface: '#121417', // Matte Selenite Graphite
        elevated: '#1A1D22', // Matte Gunmetal
        elevatedHover: '#23272F',
        line: 'rgba(255,255,255,0.08)',
        ink: '#F4F5F7', // Titanium White
        sub: '#9CA3AF', // Brushed Aluminum
        muted: '#6B7280',
        accent: '#EF233C', // AMG Performance Crimson
        accentGlow: '#FF4D63',
        ok: '#10B981',
        err: '#EF4444',
        warn: '#F59E0B',
      },
      fontSize: {
        '2xs': ['10.5px', '14px'],
      },
      spacing: {
        '4.5': '1.125rem',
      },
    },
  },
  plugins: [],
};
