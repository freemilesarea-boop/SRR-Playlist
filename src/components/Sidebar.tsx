import { Link, NavLink } from 'react-router-dom';
import { useAuthStore } from '@/store/authStore';
import BrandLogo from '@/components/BrandLogo';
import SidebarLibrarySection from '@/components/SidebarLibrarySection';
import { sidebarNavItems } from '@/lib/appNav';
import { NAV_ICONS } from '@/components/navIcons';

export default function Sidebar() {
  const isCurator = useAuthStore((s) => s.profile?.is_curator ?? false);
  // 앱에서는 이 사이드바 자체를 index.css(.native-shell)가 숨긴다 — 하단탭이 대신한다.
  const navItems = sidebarNavItems({ native: false, isCurator, storeAccount: false, hasBrand: false });
  return (
    <aside className="app-sidebar fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-line/10 bg-bg/85 backdrop-blur-xl pt-safe lg:flex">
      {/* Brand — DEUDDA Product spec: 로고 마크 + "DEUDDA." (영문 wordmark, period 포함) */}
      <div className="px-5 pt-5 pb-4">
        <Link to="/" className="inline-flex items-center gap-2.5 group">
          <BrandLogo size={28} className="transition-transform group-hover:scale-105" fallbackColorClass="text-white" />
          <span className="text-[17px] font-extrabold tracking-tight text-ink">DEUDDA<span className="text-accent">.</span></span>
        </Link>
      </div>

      <div className="flex-1 overflow-y-auto">
        <nav className="space-y-0.5 px-3 py-1">
          {navItems.map(({ to, label, icon, end }) => {
            const Icon = NAV_ICONS[icon];
            return (
            <NavLink key={to} to={to} end={end}>
              {({ isActive }) => (
                <span
                  className={`relative flex h-11 items-center gap-3 rounded-lg px-3 text-[14px] font-semibold transition-colors duration-smooth ${
                    isActive
                      ? 'bg-bg-hover text-ink'
                      : 'text-ink-mute hover:bg-bg-hover hover:text-ink'
                  }`}
                >
                  {isActive && (
                    <span className="absolute left-0 top-2 bottom-2 w-0.5 rounded-r-full bg-accent" />
                  )}
                  <Icon size={18} strokeWidth={isActive ? 2.4 : 2} className={isActive ? 'text-accent' : undefined} />
                  <span className="flex-1">{label}</span>
                </span>
              )}
            </NavLink>
            );
          })}
        </nav>

        {/* 내 라이브러리 — 좋아요한 곡 + 팔로우 플리 (사용자 어디서든 빠른 접근) */}
        <SidebarLibrarySection />
      </div>

      <div className="border-t border-line/10 px-5 py-4 font-mono text-[10px] leading-relaxed text-ink-dim">
        <p>DEUDDA · v0.2 PRO</p>
        <p className="mt-0.5 text-ink-dim/70">© Louver Studio · 2026</p>
      </div>
    </aside>
  );
}
